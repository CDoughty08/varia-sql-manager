// Where Varia's surfaces are, for the smoke suites and the Electron benches. Suites find a surface by its ARIA role and
// accessible name, through the locators here, so a restyle or a reshuffled shell changes this file rather than every
// suite. The parts with no role or name of their own (layout probes, decorative marks, a strip's text) are the class
// names in `part`, `gridPart` and `queryFacts`, used only from here and from page code that receives them as arguments.
// tests/smoke-selectors.test.ts keeps Varia's class names out of the suites and checks that each one here still exists
// in the renderer.
import { expect } from '@playwright/test'
import { underXvfb } from './xvfb.mjs'

const sqlScope = ':is([data-workspace="sql"], .popout-window:not([data-workspace="ssis-popout"]))'
const ssisScope = ':is([data-workspace="ssis"], [data-workspace="ssis-popout"])'

/**
 * CSS selectors for page code (pass them in as arguments: they are plain strings) and for the parts without a role or
 * name. The first ones are the surfaces by role and name, which page code cannot reach through a locator.
 */
export const part = {
  menubar: '[role="menubar"][aria-label="Application menu"]',
  toolbar: '[role="toolbar"][aria-label="Standard"]',
  saveDirtyDot: '.save-dirty-dot',
  queryBar: '[role="toolbar"][aria-label="SQL Editor"]',
  queryScope: '.query-scope',
  documentTabs: '[role="tablist"][aria-label="Query documents"]',
  statusBar: 'footer[aria-label="Status bar"]',
  queryStatus: '[role="status"][aria-label="Query status"]',
  statusOnlineDot: '.status-dot.online',
  explorerToolbar: '[role="toolbar"][aria-label="Object Explorer toolbar"]',
  explorerFilterToolbar: '[role="toolbar"][aria-label="Object Explorer filter and view toolbar"]',
  /** The tree by role and name: it waits for nothing, so page code can look for a tree that is not there yet. */
  explorerTree: '[role="tree"][aria-label="Object Explorer"]',
  // Shell
  titleBar: '.title-bar',
  titleBarContent: '.title-bar-content',
  titleBarLeft: '.title-bar-left',
  titleBarCaption: '.title-bar-caption',
  titleBarMenus: '.title-bar-menus',
  /** The Varia mark at the title bar's start. */
  titleBarBrand: '.title-bar-brand',
  /** The Tier 2 floating popovers for SQL backend notices and theme notices. */
  backendBanner: '.backend-banner',
  backendStatus: '.backend-status',
  themeNotice: '.theme-notice',
  workbench: '.workbench',
  /** A workbench panel's content (Object Explorer, the Query editor), `data-pane` its id, and the Dockview
   *  panel slot it is placed in; until placed it waits in a hidden holder. */
  dockPane: '.dock-pane',
  dockSlot: '.dock-slot',
  explorerPane: '.explorer',
  editorPane: '.editor-container',
  // Status bar and query status
  editorStatus: '.editor-status',
  memory: '.memory-indicator',
  statusSegment: '.status-scripting',
  statusSegmentText: '.status-scripting-text',
  statusSegmentMore: '.status-scripting-more',
  /** The state sentence and its icon. */
  queryState: '.query-status-state',
  queryStatusText: '.query-status-text',
  /** The login and SPID of the query's session. */
  querySession: '.status-session',
  notificationCount: '.notification-bell-count',
  querySegment: '.query-status-segment',
  // Document tabs
  tabName: '.tab-name',
  /** The tab's bounded name, environment and live-session area, before Pin and Close. */
  tabSelect: '.tab-select',
  /** The filename/state row and the environment/session row below it. */
  tabTitle: '.tab-title',
  tabMetadata: '.tab-metadata',
  /** Editor groups (src/renderer/src/editor-groups/): Dockview's groups inside the query editor panel, and the active one. */
  /** The editor area in the Query editor panel: every editor group, each with its tab strip above per-query bars. */
  editorArea: `${sqlScope} .editor-groups-root`,
  editorGroup: `${sqlScope} .editor-groups .dv-groupview`,
  activeEditorGroup: `${sqlScope} .editor-groups .dv-groupview.dv-active-group`,
  tabSid: '.tab-sid',
  /** The kind icon before a tab's name (kindIcon finds it by name; page code needs its box and stroke). */
  tabIcon: '.tab-icon',
  // Query output
  outputPanel: 'section[data-output-panel]',
  /** Include CSS-hidden and detached-from-drawer Monaco instances, excluding only the Messages viewer. */
  nonMessageEditors: '.monaco-editor[role="code"]:not([data-messages-editor] *)',
  previewEditor: '.cell-preview-panel .monaco-editor[role="code"]',
  outputAnnouncer: '[data-output-announcer]',
  resultsSearchIcon: '.results-search-icon',
  /** The results search box's count, drawn only: the toolbar's live region says the settled count (resultsSearchAnnouncer). */
  resultsSearchCount: '.results-search-count',
  /** The results search box (input, count, Previous and Next, Data or Columns), whose field keeps its whole placeholder until every group has folded. */
  resultsSearch: '.results-search',
  outputToolbar: '.output-toolbar',
  // Not while a run that only just started still leaves what the line said before it.
  outputStatus: '.output-status:not([data-run-starting])',
  jobProgress: '.job-strip:has(> .job-done)',
  jobNotice: '.job-notice',
  /** How the last operation over a whole result ended when it did not finish (Sort cancelled. …), beside the toolbar's strip. */
  operationNotice: '.op-notice',
  outputEmpty: '.output-empty',
  // The states kit's empty view (src/renderer/src/kit/EmptyState.tsx) and the surfaces that place one.
  emptyState: '.empty-state',
  emptyStateIcon: '.empty-state-icon',
  emptyStateTitle: '.empty-state-title',
  emptyStateDetail: '.empty-state-detail',
  /** The filled action of an empty view; a view has at most one. */
  primaryAction: 'button.primary',
  explorerEmpty: '.explorer-empty',
  workspaceEmpty: '.workspace-empty',
  dockEmpty: `${sqlScope} .dock-empty`,
  /** Object Explorer's fault view (an InlineError) and the outcome line of its Copy details. */
  explorerFault: '.explorer-fault',
  inlineErrorStatus: '.inline-error-status',
  /** An InlineError's sentence (the live region) and the note read with it. */
  inlineErrorMessage: '.inline-error-message',
  inlineErrorNote: '.inline-error-note',
  errorMessage: '.messages-error-text, .msg.error',
  errorCount: '.error-count',
  resultItem: '.rs-item',
  /** A set's caption above its grid: Collapse and its name, its rows and columns, its batch, and Save Results As. */
  resultCaption: '.rs-caption',
  /** The name in a result tab or a caption's Collapse button, which a long name ends in an ellipsis. */
  resultName: '.rt-name, .rs-caption-name',
  /** A caption's facts: rows and columns, after a named result's number. */
  resultFacts: '.rs-caption-facts',
  /** A caption's or view row's facts and filters, which are cut off before the buttons after them. */
  resultAbout: '.result-about',
  resultFilters: '.rs-filters',
  resultFilterText: '.rs-filter-text',
  resultStack: '.rs-stack',
  resultTabs: '.rt-root',
  /** A live grid's frame (LiveGridPane), which holds the grid and its strips. */
  liveGrid: '.live-grid',
  localGrid: '.local-grid',
  // Multi-Server & Cross-Engine
  crossEnginePane: '.cross-engine-pane',
  crossEngineChip: '.cross-engine-chip',
  crossEngineChipName: '.cross-engine-chip-name',
  crossEngineChipDatabase: '.cross-engine-chip-db',
  crossEngineGuardStrip: '.cross-engine-guard-strip',
  // Object Explorer
  explorerLabel: '.oe-label',
  explorerText: '.oe-text',
  /** A row's label, or a synthetic row's text. */
  explorerRowText: '.oe-label, .oe-text',
  explorerSublabel: '.oe-sublabel',
  explorerFiltered: '.oe-filtered',
  explorerTwistie: '.oe-twistie',
  explorerIcon: '.oe-icon',
  explorerBadge: '.oe-badge',
  explorerServerTop: '.oe-server-top',
  explorerServerSub: '.oe-server-sub',
  explorerServerSubEnd: '.oe-server-sub-end',
  explorerPkBadge: '.oe-pk-badge',
  explorerHeader: `${sqlScope} .explorer-header`,
  /** The tree's own box and rows, for page code that builds a probe tree to read the row styles. */
  explorerTreeView: '.explorer-tree',
  explorerRow: '.explorer-row',
  explorerProgressRow: '.explorer-row.progress',
  explorerErrorRow: '.explorer-row.error',
  explorerSyntheticRow: '.explorer-row.synthetic',
  explorerError: '.explorer-error',
  /** A row's end (RowEnd): indicators (live state chips, the environment tag), the item count, the connection dot. */
  explorerEnd: '.oe-end',
  /** A row's live status chips (ExplorerStatusService), hidden from screen readers: the row's name says them. */
  explorerChips: '.oe-chips',
  /** A one-line row with chips, and the room its name leaves the first one's glyph and count, which the row's end lies over when its word does not fit. */
  explorerChipsRow: '.has-chips',
  explorerChipsRoom: '.oe-chips-room',
  /** An object under a server's Pinned folder, and a row whose chips come from its listing (a login's). */
  explorerPinnedItem: '.oe-pinned-item',
  explorerStaticChips: '.static-chips',
  /** The Rename box, with the schema before its input. */
  explorerRename: '.explorer-rename',
  /** A name in two parts, of which the first gives way. */
  middleEllipsis: '.middle-ellipsis',
  explorerCount: '.oe-count',
  /** The buttons at a row's end (a pinned object's Unpin). */
  explorerActions: '.oe-actions',
  /** A server's connection dot; data-state says online, error or lost (the row's name and tooltip say it in words). */
  explorerDot: '.oe-dot',
  /** The glyph that marks the active query's server. */
  explorerActive: '.oe-active',
  /** Object Explorer's search (SearchPanel's pane layout) and the field around its input. */
  explorerSearch: '.object-search-pane',
  /** A Search Objects tab's document. */
  objectSearchTab: '[data-object-search]',
  /** The Search Objects tab's summary status line (distinct from SearchDetails' FactGrid copy live region). */
  objectSearchSummary: '.object-search-summary',
  objectSearchIndex: '.object-search-index',
  explorerSearchField: '.object-search-pane .object-search-field',
  explorerSearchBar: '.object-search-pane .object-search-bar',
  explorerSearchFilters: '.object-search-pane .object-search-pane-filters',
  /** The pane's footer: the selection's listing and its freshness, then the connected servers. */
  explorerFooter: `${sqlScope} .explorer-footer`,
  ssisExplorerHeader: `${ssisScope} .ssis-explorer > .explorer-header`,
  ssisExplorerFooter: `${ssisScope} .explorer-footer`,
  explorerFreshness: '.explorer-freshness',
  explorerFreshnessScope: '.explorer-freshness-scope',
  explorerServers: '.explorer-servers',
  /** The live status notice in the servers' place. */
  explorerLive: '.explorer-live',
  /** The states kit's "Updated …" or, with data-stale, "Stale since …" (src/renderer/src/kit/LivePill.tsx). */
  staleBadge: '.stale-badge',
  // Menus and the quick input
  menu: '.menu',
  menuLayer: '.menu-layer',
  // Toasts (src/renderer/src/kit/Toasts.tsx): the layer holds the stack and the two live regions that announce them.
  toastLayer: '.toast-layer',
  toastMessage: '.toast-message',
  toastStackCount: '.toast-stack-count',
  toastsWaiting: '.toast-more',
  menuMnemonic: '.menu-mnemonic',
  menuKeybinding: '.menu-keybinding',
  quickInput: '.quick-input',
  quickInputTitle: '.quick-input-title',
  quickInputLabel: '.quick-input-label',
  quickInputHighlight: '.quick-input-hl',
  quickInputGroup: '.quick-input-group',
  quickInputEmpty: '.quick-input-empty',
  // Connection environment labels (src/renderer/src/EnvironmentTag.tsx): the kit's tag, in a wrapper that bounds it per
  // place (data-place: explorer, tab, query, status or list), and the kit's pill and its label inside it.
  environmentTag: '.environment-tag',
  statusPill: '.status-pill',
  /** The states kit's live label (kit/LivePill.tsx): "Live · every 2 s", "Paused", "Stopped · backend unavailable". */
  livePill: '.live-pill',
  liveDot: '.live-dot',
  statusPillLabel: '.status-pill-label',
  /** A pill's number (StatusPill `value`: a percentage, a count), which never gives way to the label beside it. */
  statusPillValue: '.status-pill-value',
  /** The spans that hold the tag with its visually hidden prefix: the query bar's, the classic query status bar's, and the window status bar's. */
  queryEnvironment: '.query-bar-environment',
  queryStatusEnvironment: '.query-status-environment',
  statusEnvironment: '.status-environment',
  // Dialogs
  dialogWindowRoot: '.dialog-window-root',
  connectionChoice: '.connection-choice',
  connectTabBadge: '.connect-tab-badge',
  /** The Connect dialog's failure: its InlineError and the Error details under it. */
  connectFailure: '.connect-failure',
  // Connect v2's layout, for the probes that measure it: the two panes, the form's own scroll, and at its bottom the
  // outcome (busy, notices, the failure) above the footer with Connect.
  connectPanes: '.connect-panes',
  connectSourcesPane: '.connect-sources-pane',
  connectFormPane: '.connect-form-pane',
  connectFormScroll: '.connect-form-scroll',
  connectActions: '.connect-actions',
  connectOutcome: '.connect-outcome',
  connectionFooter: '.connection-footer',
  /** The saved connections' list, one of its rows (the entry with its star and ×), and a connection's colour dot. */
  connectionSources: '.connection-sources',
  connectionListRow: '.connection-list-row',
  connectionSwatch: '.connection-swatch',
  visuallyHidden: '.visually-hidden',
  /** The Connect and Connection Environment dialogs' scrolling form, and the Environment field's preview of the tag. */
  connectionScroll: '.connection-scroll',
  environmentPreview: '.environment-preview',
  optionsNote: '.options-note',
  // Object dialogs (Delete Object): the column beside the page list, the page shown in it, and a run's Steps panel
  objectDialogMain: '.object-dialog-main',
  objectDialogPage: '.object-dialog-page:not([hidden])',
  objectDialogSteps: '.object-dialog-steps',
  objectDialogCaption: '.object-dialog-caption',
  // Attach Databases: a path cell's file name, which stays visible while its folder gives way
  pathTextName: '.path-text-name',
  stepList: '.step-list',
  stepListText: '.step-list-text',
  formattingRule: '.sql-fmt-rule-row',
  formattingInfo: '.sql-fmt-rule-info',
  formattingControls: '.sql-fmt-rule-controls',
  optionsDescription: '.options-description',
  optionsForm: '.options-form',
  optionsPage: '.options-page',
  optionsRow: '.options-form-row',
  recoveryGrid: '.recovery-grid',
  modalBackdrop: '.modal-backdrop',
  // Table designer and the editor
  tableDesigner: '.table-designer',
  // The document frame
  documentHeader: '.document-header',
  documentProgress: '.document-progress',
  documentStateRoom: '.document-state-room',
  /** The header's kind of document ("Folder Properties") and the fact line. */
  documentSubtitle: '.document-subtitle',
  documentFacts: '.document-facts',
  /** The states kit's pill (src/renderer/src/kit/StatusPill.tsx), as a document header shows its state. */
  statusPill: '.status-pill',
  documentBanner: '.document-banner',
  // Property sheets in documents (src/renderer/src/kit/PropertyField.tsx & FactGrid.tsx)
  propertyField: '.property-field',
  propertyFact: '.fact-grid-row',
  inspectorTabDigit: '.inspector-tab-idx',
  inspectorTabLabel: '.inspector-tab-label',
  inspectorTabNumber: '.inspector-tab-count > :first-child',
  fieldHint: '.field-hint',
  /** The frame's scrolling content under the header and fact line. */
  documentContent: '.document-content',
  // The Activity Monitor (src/renderer/src/activity): a tile's caption, which
  // assistive technology hears in the tile's name instead.
  tileCaption: '.tile-caption-text',
  tileValue: '.tile-value',
  tileChart: '.tile-chart',
  designerText: '.designer-text',
  bookmarkGlyph: '.varia-bookmark',
  dropCaret: '.dnd-target',
  // Docking
  /** The shown compass: the workspace and the editor area each have one, hidden while no drag is over it. */
  dockingGuides: '.docking-guides[data-pane-workspace="sql"]:not([hidden])',
  dockingGuideCell: '.docking-guide-cell',
  activeDockingGuideCell: '.docking-guide-cell.active',
  dockingPreview: '.docking-preview:not([hidden])',
  /** Dockview's own highlight of where a drop lands. */
  dropHighlight: '.dv-drop-target-selection',
  /** The faded tab Dockview draws under the pointer during a drag. */
  tabGhost: '.dv-tab-ghost-drag',
  editorGroupsRoot: `${sqlScope} .editor-groups-root`,
  sqlEditorGroups: '[data-editor-workspace="sql"] .editor-groups',
  sqlActiveTab: '[data-editor-workspace="sql"] .editor-groups .query-tab.active',
  tabStudioGroups: '.tab-studio-groups',
  tabStudioTabIcon: '.tab-studio-tabs-row .query-tab .tab-icon',
  tabStudioTabEnvironment: '.tab-studio-tabs-row .query-tab .environment-tag[data-place="tab"]',
  queryPopoutDragHandle: '[data-query-popout-drag-handle]',
  /** Varia's class on Dockview's shell, next to Dockview's theme class: the dock's colours hang off it. */
  dockShell: '.varia-dock',
  // Live charts (src/renderer/src/live/LiveChart.tsx): the crosshair's tooltip (hidden from assistive technology, as the
  // status region says the same), the legend's line samples, and View as table's box (caption and grid) and caption.
  chartTooltip: '.live-chart-tip',
  chartSwatch: '.live-chart-swatch',
  chartTableWrap: '.live-chart-table-wrap',
  chartTableCaption: '.live-chart-table-caption',
  // Restore Database's stopped or unknown outcome (src/renderer/src/restore/RestoreDatabase.tsx).
  restoreWarningIcon: '.restore-run-warning > [data-icon]',
  // Restore Database's Backup Timeline (src/renderer/src/restore/BackupTimeline.tsx): a backup's mark on the track (full,
  // differential or log, by kind) and the legend's samples, which draw the same shapes.
  restoreTimelineFull: '.restore-timeline-track .restore-timeline-full',
  restoreTimelineDifferential: '.restore-timeline-track .restore-timeline-differential',
  restoreTimelineLog: '.restore-timeline-track .restore-timeline-log',
  restoreTimelineCovered: '.restore-timeline-track .restore-timeline-covered',
  restoreTimelineSwatch: '.restore-timeline-swatch',
  // The Schedules Timeline (src/renderer/src/agent/TimelineView.ts): a run's bar in a lane (hidden from assistive technology, as
  // the live region announces the active run), to click one where it is drawn.
  agentTimelineBar: '.agent-timeline-bar:not([hidden])',
  agentTimelineTooltip: '.agent-timeline-tooltip',
  // Job › Steps balanced 3-column step card flow row (src/renderer/src/agent/JobSteps.tsx).
  stepFlow: '.agent-step-flow',
  stepFlowType: '.agent-step-type',
  stepFlowOk: '.agent-step-ok',
  stepFlowBad: '.agent-step-bad',
  ssisPage: '.ssis-page',
  ssisEditorBody: '.ssis-ed-body',
  // Stand-ins: page code gives a probe element these classes to read what the stylesheet gives that surface (a menu's
  // entrance, a selected tree row, the current dialog page, an open menu-bar button) without opening one.
  menu: '.menu',
  explorerTreeBox: '.explorer-tree',
  explorerRow: '.explorer-row',
  explorerServerRow: '.explorer-row.server',
  activeDocumentTab: '.query-tab.active',
  /** The document tabs at the left end of their strip, one a row. */
  tabByDivider: '.dv-tab[style*="--tab-ring-left: 2px"]',
  dialogPages: '.object-dialog-pages',
  titleBarMenus: '.title-bar-menus'
}

/** The query status facts by key (QueryStatusSegment's keys), each in its own segment. */
export const queryFacts = {
  server: '.query-status-server',
  login: '.query-status-login',
  database: '.query-status-database',
  time: '.query-status-time',
  rows: '.query-status-rows'
}

/** GridView's parts inside a results grid (`[data-result-grid]`), by role where the grid has one. */
export const gridPart = {
  /** A results grid's root: the element with the grid role, its accessible name and its result's entry key. */
  root: '[data-result-grid]',
  scroller: '.rg-scroll',
  frame: '.rg-frame',
  strip: '.rg-strip',
  overlay: '.rg-overlay',
  head: '.rg-head',
  headPin: '.rg-head-pin',
  corner: '.rg-corner',
  columnHeader: '.rg-ch',
  columnName: '.rg-cn',
  /** The SQL type after a header's name, drawn only (screen readers read it in the tooltip). */
  columnType: '.rg-ct',
  selectedColumnHeader: '.rg-ch.sel',
  row: '[role="rowgroup"] > [role="row"]',
  pinRow: '.rg-pin-row',
  rowHeader: '[role="rowheader"]',
  /** The drawn row numbers (screen readers read each row's own header instead). */
  rowNumber: '.rg-rn',
  /** A comparison's gutter mark (− or +) before its row number, drawn only (the row's header names its kind and rows). */
  diffMark: '.rg-dm',
  /** A comparison's overview strip beside the scroll bar (aria-hidden: the gutter and chips say what it draws), and its marks. */
  overview: '.rg-overview',
  overviewMark: '.rg-overview-mark',
  cell: '[role="gridcell"]',
  selectedCell: '[role="gridcell"][aria-selected="true"]',
  loadingCell: '.rg-c.is-load',
  /** Drawn states with no ARIA of their own: the current cell, a value stored cut, an XML or JSON link, a column border under the pointer. */
  activeCell: '.rg-c.is-act',
  truncatedCell: '.rg-c.is-trunc',
  linkCell: '.rg-c.is-link',
  /** White space marks (results toolbar › White space), drawn only and hidden from screen readers; a badge names one character (CR, LF, NBSP…). */
  whitespaceMark: '.rg-ws',
  whitespaceBadge: '.rg-wsb',
  /** A header's sort button and its place among several keys, hidden from screen readers (the header's aria-sort says it). */
  sortButton: '.rg-cs',
  sortedButton: '.rg-cs.on',
  /** The sort button of the column a sort or filter builds its view by: its progress ring and percentage. */
  busySortButton: '.rg-cs.busy',
  busyPercent: '.rg-cb',
  /** The 2 px bar along the top of a grid's frame while an operation over its result runs (the toolbar's strip is its accessible copy). */
  operationBar: '.rg-op-bar',
  sortOrder: '.rg-co',
  /** A header's funnel (results grids, and a live grid's filterable columns), hidden from screen readers (Filter Column Values, Alt+Down, opens the same
   *  popover); filled while its column has a filter. */
  funnelButton: '.rg-cf',
  funnelOn: '.rg-cf.on',
  /** The funnel popover's corner resize grip, pointer only (Options sets the same size), hidden from screen readers. */
  funnelGrip: '.column-filter-grip',
  /** Search in results' marks (GridView's marks), drawn only: a matched cell, the active match, a column header a
   *  column-name search matches, and cells and headers it leaves out. The active cell's label says "search match". */
  searchMatch: '.rg-c.is-hit',
  searchCurrent: '.rg-c.is-cur',
  searchColumn: '.rg-ch.hit, .rg-ch.cur',
  searchDimmedHeader: '.rg-ch.dim',
  borderHover: '.rg-border-hover',
  /** A highlighted row (Highlight Rows), drawn in its colour; its row header's aria-description names the colour. */
  highlightedRow: '[role="rowgroup"] > [role="row"][aria-rowindex].hl',
  /** A transposed grid (transposedGridSelector): the frozen name cell of each drawn row, which names a column of the result where a
   *  table has a row number (screen readers read the row's own header), a name cell a column-name search marks, and the
   *  tint over a highlighted row's drawn column, whose column header's aria-description names the colour. */
  nameCell: '.rg-rn',
  searchName: '.rg-rn.hit, .rg-rn.cur',
  highlightBand: '.rg-band',
  /** A result diff's rows (Compare with Previous Result): added (+) and removed (−), and its differing cells: a changed
   *  value, and one equal to the other only by collation. */
  addedRow: '[role="rowgroup"] > [role="row"][aria-rowindex].tone-added',
  removedRow: '[role="rowgroup"] > [role="row"][aria-rowindex].tone-removed',
  /** A changed row's old (−) and new (+) halves in a comparison: only their changed cells are coloured. */
  changedOldRow: '[role="rowgroup"] > [role="row"][aria-rowindex].tone-changedOld',
  changedNewRow: '[role="rowgroup"] > [role="row"][aria-rowindex].tone-changedNew',
  changedCell: '[role="gridcell"].is-chg',
  changedNewValue: '.rg-new',
  changeArrow: '.rg-arrow',
  softCell: '[role="gridcell"].is-soft',
  /** A live grid's row tones (LiveGrid), drawn with no ARIA of their own: the active cell's label names the tone. */
  toneError: '.tone-error',
  toneWarning: '.tone-warning',
  toneRunning: '.tone-running',
  toneMuted: '.tone-muted'
}
/** A live grid's row tones by name, for page code that reads which tone a row has. */
export const gridTones = { error: gridPart.toneError, warning: gridPart.toneWarning, running: gridPart.toneRunning, muted: gridPart.toneMuted }
/** The data cell at a row and column, both from 0, inside a results grid. */
export const gridCellSelector = (row, column) => `[role="rowgroup"] > [role="row"][aria-rowindex="${row + 2}"] > [role="gridcell"][aria-colindex="${column + 2}"]`
/**
 * The same cell of the result (its row and column, both from 0) inside a grid drawn transposed, where the result's columns
 * are the drawn rows and its rows the drawn columns: suites keep naming the result's rows and columns whatever the
 * orientation. ARIA indices number what is drawn.
 */
export const transposedCellSelector = (row, column) => gridCellSelector(column, row)

const named = (name, exact = true) => typeof name === 'string' ? { name, exact } : { name }

// The shell

export const titleBar = page => page.locator(part.titleBar)
/** Dockview's theme classes on its shell, and whether Varia's own class sits beside them. */
// The workspace's shell: the editor area nests a second Dockview inside it.
export const dockShell = page => page.locator('.dv-shell').first().evaluate((element, own) => ({ themes: [...element.classList].filter(name => name.startsWith('dockview-theme-')).sort(), varia: element.matches(own) }), part.dockShell)
export const menubar = page => page.getByRole('menubar', { name: 'Application menu', exact: true })
/**
 * The Standard toolbar in the header: icon buttons named Connect, New query, Open, Save, Save All and Activity Monitor.
 */
export const toolbar = page => page.getByRole('toolbar', { name: 'Standard', exact: true })
export const toolbarButton = (page, name) => toolbar(page).getByRole('button', named(name))
export const saveToolbarDot = page => toolbarButton(page, 'Save').locator(part.saveDirtyDot)
const activeQuerySurface = page => page.locator(part.activeEditorGroup)
/** A query's own bar (SSMS's SQL Editor toolbar): Execute (morphing to Cancel while running), scope pill, unified Plan menu and Connection group. Scopes to the active group when given a page, or to a specific group locator. */
export const queryBar = scope => ('mainFrame' in scope ? scope.locator(part.activeEditorGroup) : scope).getByRole('toolbar', { name: 'SQL Editor', exact: true })
export const queryBarButton = (scope, name) => queryBar(scope).getByRole('button', named(name))
/** The unified `Plan ▾` menu trigger on the modern QueryBar (`Plan`, `Actual Plan`, `Live Plan`, or `Actual + Live`). */
export const queryPlanButton = scope => queryBar(scope).getByRole('button', { name: /^(?:Plan|Actual Plan|Live Plan|Actual \+ Live)$/ })
/** The open `Plan ▾` popover menu (`Execution Plan Options`). */
export const queryPlanMenu = page => page.getByRole('menu', { name: 'Execution Plan Options', exact: true })
/** An item inside the open `Plan ▾` menu, matched by ARIA role and exact accessible name. */
export const queryPlanOption = (page, name) => queryPlanMenu(page).getByRole('menuitemcheckbox', named(name)).or(queryPlanMenu(page).getByRole('menuitem', named(name)))
/** Opens the unified `Plan ▾` menu (if closed) and clicks one of its items by exact name. */
export async function clickQueryPlanOption(scope, name, page = 'mainFrame' in scope ? scope : scope.page()) {
  const trigger = queryPlanButton(scope)
  if (await trigger.getAttribute('aria-expanded') !== 'true') await trigger.click()
  await queryPlanOption(page, name).click()
}
/** The bar's width, the box of its Execute or Cancel button, where its other controls lie, and how far its two lists reach past the end of their box (0 or less: they fit). */
export const queryBarLayout = scope => queryBar(scope).evaluate(bar => {
  const box = element => element.getBoundingClientRect(), connection = bar.querySelector('[role="group"][aria-label="Connection"]')
  const control = name => bar.querySelector(`button[aria-label="${name}"]`)
  const run = ['Execute', 'Run Selection', 'Cancel'].map(control).find(Boolean)
  // The Plan button is named for the plans it includes.
  const plan = ['Plan', 'Actual Plan', 'Live Plan', 'Actual + Live'].map(control).find(Boolean)
  return {
    width: Math.round(box(bar).width),
    run: [box(run).left, box(run).right].map(edge => Math.round(edge * 10) / 10),
    lefts: [control('Parse'), plan, control('Include Client Statistics'), bar.querySelector('button[aria-label^="Read-Only Lock"]')].map(button => Math.round(box(button).left * 10) / 10),
    past: Math.round(Math.max(...[...connection.querySelectorAll('select')].map(list => box(list).right)) - box(connection).right)
  }
})
/** The chip that says the query's session has a transaction open. */
export const queryTransactionChip = scope => queryBar(scope).getByRole('button', { name: /^Open transaction/ })
/** The same chip in a window's status bar. */
export const statusTransactionChip = page => statusBar(page).getByRole('button', { name: /^Open transaction/ })
/** Which of the connection's facts and the open transaction's chip a window's status bar has room to show: a name cut short counts, one with no letters left does not. */
export const statusFactsRead = page => statusBar(page).evaluate((bar, facts) => {
  const status = bar.querySelector('[role="status"][aria-label="Query status"]'), { left, right } = status.getBoundingClientRect()
  const read = item => {
    if (!item?.checkVisibility() || item.hasAttribute('data-squeezed')) return false
    const box = item.getBoundingClientRect()
    return box.width > 0 && box.left >= left - 1 && box.right <= right + 1
  }
  return { server: read(status.querySelector(facts.server)), database: read(status.querySelector(facts.database)), chip: read(status.querySelector('button[aria-label^="Open transaction"]')) }
}, queryFacts)
/** Whether the BigQuery estimate beside the active query's scope label shows its whole text. */
export const queryEstimateWhole = page => queryBar(page).getByRole('status', { name: /^Estimate: / }).evaluate(chip =>
  [chip, ...chip.querySelectorAll('*')].every(item => item.scrollWidth <= item.clientWidth || getComputedStyle(item).display === 'inline'))
/** The bar widths from `from` to `to`, every 5px, at which `label` is cut as the BigQuery estimate. The bar is as it was afterwards. */
export const queryEstimateCutWidths = (page, label, [from, to]) => queryBar(page).evaluate((bar, [label, from, to]) => {
  const chip = bar.querySelector('[role="status"][aria-label^="Estimate: "]'), texts = document.createTreeWalker(chip, NodeFilter.SHOW_TEXT)
  let text = texts.nextNode()
  while (text && !text.data.trim()) text = texts.nextNode()
  const { data } = text, style = bar.getAttribute('style'), cut = []
  text.data = label
  bar.style.flex = 'none'
  for (let width = from; width <= to; width += 5) {
    bar.style.width = `${width}px`
    if ([chip, ...chip.querySelectorAll('*')].some(item => item.scrollWidth > item.clientWidth && getComputedStyle(item).display !== 'inline')) cut.push(width)
  }
  text.data = data
  if (style === null) bar.removeAttribute('style')
  else bar.setAttribute('style', style)
  return cut
}, [label, from, to])
/** How the scope label shows in its room: `whole`, `cut`, or `gone` where the transaction chip has the room. */
export const queryScopeFit = scope => queryScope(scope).evaluate(label => {
  const box = label.getBoundingClientRect(), room = label.parentElement.getBoundingClientRect(), text = label.firstElementChild
  return !box.width || box.bottom <= room.top + 1 ? 'gone' : text.scrollWidth > text.clientWidth || box.right > room.right + 1 ? 'cut' : 'whole'
})
/** Where the bar's buttons other than the transaction chip start, in whole pixels, in the order they are written. */
export const queryBarButtonStarts = scope => queryBar(scope).evaluate(bar => [...bar.querySelectorAll('button:not([aria-label^="Open transaction"])')]
  .filter(button => !button.closest('[aria-label="Connection"]')).map(button => Math.round(button.getBoundingClientRect().left)))
/** The free pixels between the transaction chip and what follows it in the bar: under 0, the chip lies under it. */
export const queryTransactionChipGap = scope => queryBar(scope).evaluate(bar => {
  const chip = bar.querySelector('button[aria-label^="Open transaction"]').getBoundingClientRect()
  const next = [...bar.querySelectorAll('button, [role="status"], select')].map(item => item.getBoundingClientRect()).filter(box => box.width > 1 && box.right > chip.right + 1)
  return Math.round((Math.min(...next.map(box => box.left)) - chip.right) * 10) / 10
})
export const queryScope = scope => queryBar(scope).locator(part.queryScope)
export const queryConnection = scope => queryBar(scope).getByRole('group', { name: 'Connection', exact: true })
/** The active query's server and database lists in its query bar. */
export const queryServer = scope => ('mainFrame' in scope ? activeQuerySurface(scope) : scope).getByLabel('Query Server', { exact: true })
export const queryDatabase = scope => ('mainFrame' in scope ? activeQuerySurface(scope) : scope).getByLabel('Query Database', { exact: true })
/** What a server dragged from Object Explorer onto a query will do (the card under a tab, the editor's plate, the insert hint). */
export const serverDropCard = page => page.getByRole('status', { name: 'Server drop', exact: true })
/** The global file, command and layout notifications in the toast layer (matched by DOM locator even when a modal marks the layer inert). */
export const banner = page => page.locator(`${part.toastLayer} [data-toast-key^="global:"]`)
/** The command, file and layout error/warning notifications. */
export const errorBanner = page => banner(page).and(page.locator('[data-severity="error"]'))
export const warningBanner = page => banner(page).and(page.locator('[data-severity="warning"]'))
export const backendBanner = page => page.locator(part.backendBanner)
export const themeNotice = page => page.locator(part.themeNotice)
export const layoutError = page => banner(page).and(page.locator('[data-toast-key="global:layout"]'))
/** How many of the page's shown codicons have no glyph; -1 before any is shown. */
export const blankIcons = page => page.evaluate(() => {
  const icons = [...document.querySelectorAll('.codicon')].filter(icon => icon.checkVisibility())
  return icons.length ? icons.filter(icon => ['none', 'normal', '""'].includes(getComputedStyle(icon, '::before').content)).length : -1
})
export const statusBar = page => page.getByRole('contentinfo', { name: 'Status bar', exact: true })
/** A point of the status bar with no control under it. */
export const blankStatusPoint = page => statusBar(page).evaluate(bar => {
  const box = bar.getBoundingClientRect(), y = box.top + box.height / 2
  for (let x = box.left + box.width / 2; x < box.right; x += 8) {
    const hit = bar.ownerDocument.elementFromPoint(x, y)
    if (hit && bar.contains(hit) && !hit.closest('button, a, input, select, [tabindex]')) return { x, y }
  }
  return null
})
/**
 * The status bar's backend segment once the backend is ready: Ready, with the runtime in its tooltip ('fake' for the
 * fake backend; by default the real one's .NET).
 */
export const backendReady = (page, runtime = /\.NET \d+\./) => statusBar(page).getByTitle(new RegExp('^SQL backend: ' + (typeof runtime === 'string' ? runtime.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') : runtime.source)))
/**
 * Where each workbench panel's content is and why it might not show: in its Dockview slot or still in the hidden holder,
 * the computed visibility and box of the content and of Dockview's render overlay around it, plus the page's visibility
 * and size. Plain data, for a failure message.
 */
export function workbenchPanes(page) {
  return page.evaluate(async ({ pane, slot }) => {
    const box = element => { const { x, y, width, height } = element.getBoundingClientRect(); return [x, y, width, height].map(Math.round).join(',') }
    const style = element => { const computed = getComputedStyle(element); return `${computed.display}/${computed.visibility}` }
    // Dockview places an always-rendered panel's overlay from an animation frame: an overlay with a size but no left/top
    // never had that frame, so say whether the page runs frames at all.
    const frame = await new Promise(resolve => {
      const timer = setTimeout(() => resolve('none within 2 s'), 2000)
      requestAnimationFrame(() => { clearTimeout(timer); resolve('ran') })
    })
    return {
      visibilityState: document.visibilityState, hasFocus: document.hasFocus(), viewport: `${innerWidth}x${innerHeight}`, animationFrame: frame,
      docks: document.querySelectorAll('.dv-dockview').length, overlays: document.querySelectorAll('.dv-render-overlay').length,
      panes: [...document.querySelectorAll(pane)].map(host => {
        const placed = host.parentElement?.matches(slot) ? host.parentElement : null
        // Dockview renders always-rendered panels in an overlay layer positioned over their group.
        const overlay = placed?.closest('.dv-render-overlay')
        return {
          id: host.dataset.pane, placed: !!placed, holder: placed ? undefined : host.parentElement ? `${host.parentElement.tagName.toLowerCase()}${host.parentElement.hidden ? '[hidden]' : ''}` : 'detached',
          host: `${style(host)} ${box(host)}`, overlay: overlay ? `${style(overlay)} ${box(overlay)} ${overlay.style.cssText}` : undefined
        }
      })
    }
  }, { pane: part.dockPane, slot: part.dockSlot })
}

/** How long the failure report may take: a renderer too busy to answer must not turn a 30 s failure into the suite's watchdog. */
const reportMs = 5000

/**
 * Waits for the query editor a new window shows. When it does not show, the error says where each workbench panel's
 * content was (workbenchPanes), so a launch that never shows its panels names the cause instead of only "hidden".
 */
export async function expectEditorShown(page, { timeout = 30000 } = {}) {
  try { await expect(editorSurface(page)).toBeVisible({ timeout }) } catch (error) {
    let timer
    const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`no answer within ${reportMs / 1000} s`)), reportMs) })
    const panes = await Promise.race([workbenchPanes(page), late])
      .catch(failure => ({ unavailable: failure instanceof Error ? failure.message : String(failure) }))
      .finally(() => clearTimeout(timer))
    const report = '\nWorkbench panels: ' + JSON.stringify(panes, null, 2)
    // Playwright's ExpectError writes its stack from the message when made, and Node prints an uncaught error's stack.
    const original = error.message
    error.message = original + report
    if (typeof error.stack === 'string') error.stack = error.stack.includes(original) ? error.stack.replace(original, () => error.message) : error.message + '\n' + error.stack
    throw error
  }
}
/** The header's search box (the command centre). */
export const searchBox = page => titleBar(page).getByRole('button', { name: 'Search', exact: true })
/**
 * The title bar's parts that lie over each other or past its end, now and, with `mac`, in macOS's form of it (the document's
 * name, no menus) at every width down to `mac`: only a real Mac draws that one, and its folds depend on the width alone.
 */
export const titleBarOverlaps = (page, mac) => titleBar(page).evaluate((bar, { part, mac }) => {
  const content = bar.querySelector(part.titleBarContent), left = bar.querySelector(part.titleBarLeft)
  const measure = () => {
    const end = content.getBoundingClientRect()
    const shown = [...content.querySelectorAll(`${part.titleBarMenus}, ${part.titleBarCaption}, [role="tablist"], button[aria-label="Search"], [role="toolbar"]`)]
      .filter(item => item.checkVisibility({ visibilityProperty: true })).map(item => ({ name: item.getAttribute('aria-label') ?? 'Caption', box: item.getBoundingClientRect() }))
    return shown.filter(({ box }, index) => box.right > (shown[index + 1]?.box.left ?? end.right) + 0.5).map(({ name }) => `${name} at ${Math.round(end.width)}`)
  }
  if (!mac) return measure()
  const { platform, overlay } = bar.dataset, menus = bar.querySelector(part.titleBarMenus), own = bar.querySelector(part.titleBarCaption)
  const caption = own ?? Object.assign(document.createElement('span'), { className: part.titleBarCaption.slice(1), textContent: 'A query with a long name.sql - server - Varia SQL Manager' })
  try {
    Object.assign(bar.dataset, { platform: 'darwin', overlay: 'false' })
    if (menus) menus.style.display = 'none'
    if (!own) left.querySelector(part.titleBarBrand).after(caption)
    const found = measure()
    for (let width = Math.floor(content.getBoundingClientRect().width); width >= mac; width -= 5) { content.style.width = `${width}px`; found.push(...measure()) }
    return found
  } finally {
    content.style.width = ''
    if (menus) menus.style.display = ''
    if (!own) caption.remove()
    Object.assign(bar.dataset, { platform, overlay })
  }
}, { part, mac })
/** The status bar's Object Explorer segment (renames, scripting, notices), a live region. */
export const statusSegment = page => statusBar(page).locator(part.statusSegment)
export const editorStatus = page => statusBar(page).locator(part.editorStatus)
export const caretStatus = page => editorStatus(page).getByLabel(/^Line \d+, column \d+, character \d+$/)
export const inputModeStatus = page => editorStatus(page).getByTitle(/ mode \(Insert switches to/)
export const lineEndingStatus = page => editorStatus(page).getByTitle('Line endings', { exact: true })
export const encodingStatus = page => editorStatus(page).getByTitle('Encoding', { exact: true })
export const readOnlyStatus = page => editorStatus(page).getByText('Read-only', { exact: true })
export const memoryIndicator = page => statusBar(page).locator(part.memory)
export const memoryBreakdown = page => page.getByRole('region', { name: 'Memory Usage', includeHidden: true })
export const memoryUsage = (page, feature) => page.locator(`.memory-details .memory-row[data-feature="${feature}"] .memory-usage`)
/** The Search Indexer row's Saved on disk line: the saved index's files against its limit, and how it stands. */
export const memorySaved = page => page.locator('.memory-details .memory-row[data-feature="index"] .memory-store')
/** The active document's status: its state sentence and connection facts, or a value document's kind. */
export const queryStatus = page => page.getByRole('status', { name: 'Query status', exact: true })
/** One query status fact by key: server, login, database, time or rows. */
export const queryFact = (page, key) => {
  if (!Object.hasOwn(queryFacts, key)) throw new Error('No query status fact ' + key)
  return queryStatus(page).locator(queryFacts[key])
}
export const querySession = page => queryStatus(page).locator(part.querySession)

// Documents

export const documentTabs = page => page.getByRole('tablist', { name: 'Query documents', exact: true })
/** The document tabs' names, as drawn. */
export const documentTabNames = page => documentTabs(page).locator(part.tabName)
export const documentTab = (page, name) => documentTabs(page).getByRole('tab', named(name))
/** The active document's tab: the tab its group shows, in the active group (each group has a tab strip and a selected tab). */
export const activeDocument = page => page.locator(part.activeEditorGroup).getByRole('tablist', { name: 'Query documents', exact: true }).getByRole('tab', { selected: true })
export const activeDocumentName = page => activeDocument(page).getAttribute('aria-label')
/** Capture before switching tabs or windows. The ID stays with a document across renames, splits and moves. */
export const documentTabId = async tab => {
  const id = await tab.evaluate(element => element.querySelector('[data-tab-id]')?.dataset.tabId)
  if (!id) throw new Error('Expected a document tab with a non-empty data-tab-id.')
  return id
}
const tabIdSelector = id => `[data-tab-id="${id.replace(/["\\]/g, '\\$&')}"]`
/** The editor groups in order, and the tabs of one. */
export const editorGroups = page => page.locator(part.editorGroup)
/** The group showing this document in the given window. Pass { id } when two tabs share a name. */
export const editorGroupForDocument = (page, document) => typeof document === 'string'
  ? page.getByRole('region', { name: `Editor group: ${document}`, exact: true })
  : editorGroups(page).filter({ has: documentTabs(page).getByRole('tab', { selected: true }).locator(tabIdSelector(document.id)) })
export const editorGroupTabs = group => group.getByRole('tablist', { name: 'Query documents', exact: true }).getByRole('tab')
/** The divider beside Object Explorer in the workbench's dock, whose own dividers come before an editor group's. */
export const dockPanelSash = page => page.locator('.dv-split-view-container.dv-horizontal > .dv-sash-container > .dv-sash:not(.dv-disabled)').first()
export const editorGroupSash = (page, orientation = 'horizontal') =>
  page.locator(part.editorArea).locator(`.dv-split-view-container.dv-${orientation} > .dv-sash-container > .dv-sash:not(.dv-disabled)`)
export const documentTabFullyShown = tab => tab.evaluate(tab => {
  const box = tab.getBoundingClientRect(), view = tab.closest('[role="tablist"]').getBoundingClientRect()
  return box.left >= view.left - 1 && box.right <= view.right + 1 && box.top >= view.top - 1 && box.bottom <= view.bottom + 1
})
/** The visible portion of a tab clipped at the right edge, for pointer selection without Playwright scrolling it first. */
export const partiallyVisibleDocumentTab = group => editorGroupTabs(group).evaluateAll(tabs => {
  const view = tabs[0].closest('[role="tablist"]').getBoundingClientRect()
  const tab = tabs.find(tab => { const box = tab.getBoundingClientRect(); return box.left < view.right - 24 && box.right > view.right + 24 })
  if (!tab) return undefined
  const box = tab.getBoundingClientRect()
  return { name: tab.getAttribute('aria-label'), x: view.right - 12, y: box.y + box.height / 2 }
})
export const newQueryInGroupButton = group => group.getByRole('button', { name: 'New Query in This Group', exact: true })
/** A visible empty part of a tab strip, excluding tabs and their shelf controls. */
export const emptyQueryStripPoint = group => group.getByRole('tablist', { name: 'Query documents', exact: true }).evaluate(strip => {
  const box = strip.getBoundingClientRect(), y = box.top + Math.min(12, box.height / 2)
  for (let x = box.right - 8; x > box.left + 8; x -= 12) {
    const hit = strip.ownerDocument.elementFromPoint(x, y)
    if (hit && strip.contains(hit) && !hit.closest('.dv-tab, button, input, [role="group"]')) return { x, y }
  }
  return null
})
/** The place beside a strip for its count of tabs out of view, blank while every tab shows. */
export const tabCountPlace = group => group.locator('.tab-strip-more')
/** The count of tabs a strip has scrolled out of view, and the list it opens. */
export const tabsOutOfViewButton = group => group.getByRole('button', { name: /^Show [1-9]\d* tabs? out of view$/ })
export const tabsOutOfViewList = group => group.getByRole('group', { name: 'Tabs out of view', exact: true })
/** The line in a strip that shows where a dragged tab would land. */
export const tabDropCaret = group => group.locator('.dv-tab--reorder-before, .dv-tab--reorder-after')
/** One editor group's independent pinned or unpinned shelf and its row count. */
export const tabShelf = (scope, pinned = false) => scope.locator(`[data-shelf-controls="${pinned ? 'pinned' : 'unpinned'}"]`)
export const tabShelfRows = (scope, pinned = false) => tabShelf(scope, pinned).getAttribute('data-rows')
/** Points on the line under a shelf: at the foot of its inactive tabs in view, of its list of hidden tabs, and beside the strip. */
export const shelfLinePoints = (group, pinned = false) => group.evaluate((group, key) => {
  const strip = group.querySelector('.query-shelves').getBoundingClientRect(), shelf = group.querySelector(`[data-shelf-controls="${key}"]`).getBoundingClientRect()
  const y = Math.round(shelf.bottom) - 1, beside = group.querySelector('.tab-strip-more').getBoundingClientRect()
  const feet = [...group.querySelectorAll(`.dv-tab.dv-inactive-tab[data-tab-shelf="${key}"], [data-shelf-controls="${key}"] .query-shelf-more`)].map(node => node.getBoundingClientRect())
    .filter(box => Math.abs(box.bottom - shelf.bottom) < 1 && box.left >= strip.left && box.right <= strip.right + 1)
  return { beside: { x: Math.round(beside.x + 4), y }, feet: feet.map(box => ({ x: Math.round(box.x + box.width / 2), y })) }
}, pinned ? 'pinned' : 'unpinned')
export const tabStackFeedback = scope => scope.getByRole('status', { name: 'Tab stack height', exact: true })
/** The visible native tab strip viewport, including its vertical scroll offset for stacks taller than the group. */
export const tabStackScrollTop = scope => documentTabs(scope).evaluate(strip => parseFloat(strip.style.getPropertyValue('--tab-stack-scroll-top')) || 0)
/** A document's tab with its Close button: the target of the tab's menu. */
export const documentTabSlots = page => documentTabs(page).locator('[data-tab-id]')
/** The tab (Dockview's tab element, which has the role, name, selection and focus) around a slot. */
export const slotTab = slot => slot.locator('xpath=ancestor::*[@role="tab"][1]')
/** Every open document's tab, in any group. */
export const openDocuments = documentTabSlots
export const openDocument = documentTab
/** Selects a document through its tab or its shelf's overflow list when the tab is outside the shown rows. */
export const selectOpenDocument = async (page, name) => {
  const tab = documentTab(page, name)
  // A close or resize can promote the tab after its overflow flag is read, disabling the old opener. Retry the whole
  // choice with short ordinary clicks, so Playwright re-reads the shelf instead of waiting on a now-obsolete button.
  await expect(async () => {
    if (await tab.getAttribute('data-tab-overflow') !== null) {
      const section = await tab.getAttribute('data-tab-shelf') === 'pinned' ? 'pinned' : 'query'
      const strip = tab.locator('xpath=ancestor::*[@role="tablist"][1]')
      const overflow = strip.getByRole('button', { name: new RegExp(`^Show \\d+ more ${section} tabs?$`) })
      const choice = strip.getByRole('group', { name: `More ${section} tabs`, exact: true }).getByRole('button', named(name))
      if (!await choice.isVisible()) await overflow.click({ timeout: 2000 })
      await choice.click({ timeout: 2000 })
    } else {
      if (!await documentTabFullyShown(tab)) await tab.evaluate(tab => tab.focus({ preventScroll: true }))
      await tab.click({ timeout: 2000 })
    }
    await expect(tab).toHaveAttribute('aria-selected', 'true', { timeout: 2000 })
  }).toPass({ timeout: 15000, intervals: [100, 250, 500] })
}
export const pinDocumentButton = (page, name, pinned = false) => documentTabs(page).getByRole('button', { name: `${pinned ? 'Unpin' : 'Pin'} ${name}`, exact: true })
/** Rename Tab's text box, in the tab being renamed. */
export const tabNameBox = page => documentTabs(page).getByRole('textbox', { name: 'Tab Name', exact: true })
export const closeDocumentButton = (page, name) => documentTabs(page).getByRole('button', { name: 'Close ' + name, exact: true })
/** The marks a document tab draws after its name. */
export const unsavedMark = scope => scope.getByRole('img', { name: 'Unsaved changes', exact: true })
export const readOnlyMark = scope => scope.getByRole('img', { name: 'Read-only', exact: true })
export const executingMark = scope => scope.getByRole('img', { name: 'Executing', exact: true })
/** A tab's kind icon, drawn before its name and named by the kind: Transact-SQL, XML document, JSON document, Execution plan or Table Designer. */
export const kindIcon = (tab, kind) => tab.getByRole('img', { name: kind, exact: true })
/** A Monaco view in the given window, group or document, excluding output viewers (Cell Preview and Messages). */
export const editorSurface = scope => scope.locator('.monaco-editor[role="code"]:not([data-messages-editor] *, .cell-preview-panel *)')
export const editorTextbox = scope => editorSurface(scope).locator('[role="textbox"]')
export const editorViewLines = scope => editorSurface(scope).locator('.view-lines')
export const editorDocumentKeys = process.platform === 'darwin'
  ? { top: 'Meta+ArrowUp', bottom: 'Meta+ArrowDown' }
  : { top: 'Control+Home', bottom: 'Control+End' }
export const queryHintLabels = scope => editorViewLines(scope).locator('.query-hint-inline')
/** The space that lines a label up with the others. */
export const queryHintGaps = scope => editorViewLines(scope).locator('.query-hint-gap')
/** Whether a hint label is drawn at the window point. */
export const queryHintAt = (page, point) => page.evaluate(({ x, y }) => !!document.elementFromPoint(x, y)?.closest('.query-hint-inline'), point)
export const queryHintSeams = scope => queryHintLabels(scope).evaluateAll(parts => parts.slice(1).map((span, index) => {
  const before = parts[index]
  return {
    gap: span.getBoundingClientRect().left - before.getBoundingClientRect().right,
    radius: [getComputedStyle(before).getPropertyValue('--hint-right-radius').trim(),
      getComputedStyle(span).getPropertyValue('--hint-left-radius').trim()],
    margin: getComputedStyle(span).marginInlineStart
  }
}))
const traceStyles = { background: '.query-hint-trace-background', outline: '.query-hint-trace-outline', underline: '.query-hint-trace-underline' }
export const queryTraceHighlights = (scope, style) => editorSurface(scope).locator(traceStyles[style])
export const queryHintActions = scope => editorSurface(scope).locator('.query-hint-action')
export const queryHintPlan = page => page.locator('[data-bq-plan-tab]').getByTestId('bq-plan-viewer')
export function queryHintParameter(page) {
  const dialog = page.getByRole('dialog', { name: 'BigQuery Query Parameters', exact: true })
  return {
    chip: queryBar(page).getByRole('button', { name: /^Parameters \(1\)/ }),
    dialog, type: dialog.getByLabel('Type for @input', { exact: true }),
    value: dialog.getByLabel('Value for @input', { exact: true }),
    array: dialog.getByLabel('ARRAY for @input', { exact: true }),
    positionalType: dialog.getByLabel('Type for ?1', { exact: true }),
    positionalValue: dialog.getByLabel('Value for ?1', { exact: true }),
    close: dialog.getByRole('button', { name: 'Close', exact: true })
  }
}
export const queryHintPlanHistory = page => page.getByRole('region', { name: 'Retained plans', exact: true })
export const queryHintHistory = page => page.getByRole('region', { name: 'Local Query History', exact: true })
export function starExpansionNotice(page, count) {
  const approve = page.getByRole('button', { name: 'Expand all ' + count + ' columns', exact: true })
  const notice = toasts(page).filter({ has: approve })
  return { notice, approve, cancel: notice.getByRole('button', { name: 'Dismiss notification', exact: true }) }
}
export function queryRunReview(page, kind) {
  const dialog = page.getByRole('dialog', { name: 'Review ' + kind, exact: true })
  return { dialog, target: dialog.getByText(/^(?:SQL Server|BigQuery) · /), sql: dialog.getByLabel('SQL to execute'),
    approve: dialog.getByRole('button', { name: 'Run Statement', exact: true }) }
}
export function queryRunCost(page) {
  const dialog = queryCostPrompt(page)
  return { dialog, approve: dialog.getByRole('button', { name: 'Run', exact: true }) }
}
export const queryHintJobDetails = page => page.getByRole('region', { name: 'Job details', exact: true })
export const queryHintJobStatements = (page, verb) => queryHintJobDetails(page).getByRole('button', named(verb + ' Statements in Grid'))
export const queryHintOverflow = scope => editorSurface(scope).locator('.query-hint-overflow')
export const queryHintMenuItem = (page, name) => openMenus(page).getByRole('menuitem', { name, exact: true })
/** Options may open in a separate OS window. Scope tree pages and settings by their stable IDs, including Search. */
export function queryHintOptions(window) {
  const dialog = window.getByRole('dialog', { name: 'Options', exact: true })
  return {
    dialog, heading: optionsHeading(dialog),
    page: id => dialog.locator(`[data-page="textEditor.queryHints.${id}"]`),
    control: id => dialog.locator(`[data-setting="textEditor.queryHints.${id}"]`),
    hintKind: dialog.getByRole('combobox', { name: 'Hint to Customize', exact: true }),
    appearance: dialog.getByRole('group', { name: 'Customize a hint', exact: true }),
    hintPreview: type => dialog.locator(`[data-hint-preview="${type}"]`),
    themePreview: name => dialog.getByRole('group', { name: name + ' preview', exact: true }),
    button: name => dialog.getByRole('button', { name, exact: true }),
    preset: dialog.getByRole('combobox', { name: 'Visibility Preset', exact: true }),
    preview: dialog.getByRole('table', { name: 'Preset preview', exact: true }),
    modified: dialog.getByRole('group', { name: 'Filter options', exact: true }).getByRole('button', { name: /^Modified \d+$/ }),
    search: dialog.getByRole('searchbox', { name: 'Search Options', exact: true }),
    conflict: dialog.getByRole('alert').filter({ hasText: 'Settings changed elsewhere' })
  }
}
export const editorFindWidget = scope => editorSurface(scope).locator('.find-widget')
/** The sizes of the open Find box's buttons after its match count, and whether their centers differ by more than half a pixel. */
export const editorFindButtons = scope => editorFindWidget(scope).evaluate(box => {
  const buttons = ['find-previous-match', 'find-next-match', 'find-selection', 'widget-close'].map(name => box.querySelector(`.codicon-${name}`).getBoundingClientRect())
  const centers = buttons.map(button => button.top + button.height / 2)
  return { sizes: [...new Set(buttons.map(button => `${Math.round(button.width)}x${Math.round(button.height)}`))], uneven: Math.max(...centers) - Math.min(...centers) > 0.6 }
})
// Read rendered SQL even when Monaco has added inline decorations since the previous assertion.
// Remove only hint nodes in a detached copy. Brackets and spaces in the source are significant.
const sourceText = lines => lines.evaluate(view => {
  const hints = '.query-hint-inline, .query-hint-gap'
  if (!view.querySelector(hints)) return view.innerText
  const copy = view.cloneNode(true)
  for (const node of copy.querySelectorAll(hints)) node.remove()
  return Array.from(copy.querySelectorAll('.view-line'), line => line.textContent).join('\n')
})
export const editorText = page => sourceText(editorViewLines(page))
/**
 * The boxes around the query editor that are scrolled or can be, each as `tag.class by N` (asked to scroll 200 pixels
 * down and right, then put back) or `tag.class scrolled to top,left`. None expected (docs/architecture.md, "A dock shell
 * and the editor's slot clip"). Monaco's own boxes are left out: it turns such a scroll into its own.
 */
export const editorScrollableAncestors = scope => editorSurface(scope).evaluateAll(editors => editors.flatMap(editor => {
  const found = []
  for (let element = editor.parentElement; element; element = element.parentElement) {
    const top = element.scrollTop, left = element.scrollLeft
    element.scrollTop = top + 200; element.scrollLeft = left + 200
    const moved = Math.max(element.scrollTop - top, element.scrollLeft - left)
    element.scrollTop = top; element.scrollLeft = left
    const name = `${element.tagName.toLowerCase()}.${[...element.classList].join('.')}`
    // A box already at its end cannot move further, and a fraction of a pixel is rounding, not room to scroll.
    if (top >= 1 || left >= 1) found.push(`${name} scrolled to ${top},${left}`)
    else if (moved >= 1) found.push(`${name} by ${moved}`)
  }
  return found
}))
/**
 * The shown editors (a query's, a plan's XML) whose Monaco view is not the size of the slot it sits in, each as
 * `editor WxH in slot WxH` (none expected); with no editor shown to measure, it says so. A view taller than its slot
 * keeps its last lines and the end of its scrollbar under whatever is below it.
 */
export const editorSlotMismatches = page => page.locator(part.editorPane).evaluateAll(slots => {
  const size = element => { const box = element.getBoundingClientRect(); return [Math.round(box.width), Math.round(box.height)] }
  const shown = slots.filter(slot => slot.checkVisibility() && slot.querySelector('.monaco-editor'))
  if (!shown.length) return ['no editor is shown']
  return shown.flatMap(slot => {
    const [width, height] = size(slot.querySelector('.monaco-editor')), [slotWidth, slotHeight] = size(slot)
    return Math.abs(width - slotWidth) > 1 || Math.abs(height - slotHeight) > 1 ? [`editor ${width}x${height} in slot ${slotWidth}x${slotHeight}`] : []
  })
})
/** The query editor's rendered lines (one each, whatever their text). */
export const editorLines = page => editorViewLines(page).locator('.view-line')
export const editorOverflowHosts = scope => scope.locator('.editor-overflow-widgets')
export const editorHover = (scope, contents) => scope.locator('.monaco-hover').filter({ hasText: contents })
/** Rendered Monaco marker spans, including the SVG underline paint applied by Monaco's theme. */
export const editorDiagnosticMarks = (scope, severity = 'error') => editorSurface(scope).locator(severity === 'warning' ? '.squiggly-warning' : '.squiggly-error')
export const sqlQueryIssues = page => page.getByRole('status', { name: 'SQL query issues', exact: true })
export const suggestionWidget = scope => scope.locator('[widgetid="editor.widget.suggestWidget"]:visible')
export const quickFixMenu = scope => scope.getByRole('listbox', { name: 'Action Widget', exact: true })
export const suggestionItems = scope => scope.getByRole('listbox', { name: 'Suggest', exact: true }).getByRole(process.platform === 'win32' ? 'listitem' : 'option')
/** Monaco uses listitem on Windows and option elsewhere for its Suggest entries. */
export const suggestionOption = (scope, label) => {
  const name = new RegExp('^' + label.replace(/[|\\{}()[\]^$+*?.]/g, '\\$&') + '(?:,|$)')
  return scope.getByRole('listbox', { name: 'Suggest', exact: true }).getByRole(process.platform === 'win32' ? 'listitem' : 'option', { name })
}
/** The text of the active editor group's editor, where several groups each show a query. */
export const activeGroupEditorText = page => editorText(page.locator(part.activeEditorGroup))
/** The lines Monaco draws in the editor inside `scope`: a Peek card's or Peek tab's read-only definition editor. */
export const editorTextIn = scope => sourceText(scope.locator('.monaco-editor .view-lines'))
/** The active group's query editor text, where a Peek tab in the same group has a Monaco editor of its own. */
export const queryEditorText = page => page.locator(part.activeEditorGroup).locator('.editor-host .monaco-editor .view-lines').innerText()
/** Peek's definition editor (Monaco, read-only) inside a Peek card or tab, by its text's accessible name. */
export const peekDefinitionText = scope => scope.getByRole('textbox', { name: /^Definition text/ })
/** The body-level hosts of Peek editors' hover and message widgets in a window (createQueryEditor's widget host). */
export const peekEditorWidgetHosts = page => page.locator('.editor-overflow-widgets[data-peek-editor]')
/** Peek's card on an object (`dbo.Orders`), beside an Object Explorer row or a name in a query editor. */
export const peekCard = (page, name) => page.getByRole('dialog', { name: `Peek: ${name}`, exact: true })
/** Whether a Peek card is drawn beside a name in a query editor rather than beside an Object Explorer row. */
export const peekCardInEditor = card => card.evaluate(element => element.getAttribute('data-peek-placement') === 'editor')
/** The window point in the middle of `word`'s first appearance in the text of the editor inside `scope`, for pointer gestures. */
const visibleWordPoint = (scope, word) => editorSurface(scope).evaluateAll((editors, word) => {
  for (const editor of editors) {
    const lines = editor.querySelector('.view-lines')
    if (!lines || !editor.getClientRects().length) continue
    const viewport = editor.getBoundingClientRect()
    const walker = editor.ownerDocument.createTreeWalker(lines, NodeFilter.SHOW_TEXT)
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const at = node.nodeValue.indexOf(word)
      if (at < 0) continue
      const range = editor.ownerDocument.createRange()
      range.setStart(node, at)
      range.setEnd(node, at + word.length)
      const box = range.getBoundingClientRect()
      const x = box.left + box.width / 2, y = box.top + box.height / 2
      if (box.width && box.height && x >= viewport.left && x < viewport.right && y >= viewport.top && y < viewport.bottom) return { x, y }
    }
  }
}, word)

export async function editorWordPoint(scope, word) {
  // Monaco's model can update before its visible lines. Use the coordinates from the successful paint.
  let point
  await expect.poll(async () => {
    point = await visibleWordPoint(scope, word)
    return point
  }, { message: 'Waiting for the editor to show ' + word, timeout: 15_000 }).toBeTruthy()
  return point
}

// Panes: the dock's panels, each with a tab in its group's header

const paneTitles = { explorer: 'Object Explorer', editor: 'Query Editor' }
const paneMoves = { left: 'Dock Left', right: 'Dock Right', top: 'Dock Top', bottom: 'Dock Bottom', close: 'Close', window: 'Move into New Window', main: 'Move Back into Main Window' }
export const pane = (page, id) => page.locator(`[data-pane="${id}"][data-pane-workspace="sql"]`)
export const paneTab = (page, id) => page.locator(`[data-pane-tab="${id}"][data-pane-workspace="sql"]`)
/** The docked group a panel's tab is in: its header and the panel. */
export const paneGroup = tab => tab.locator('xpath=ancestor::*[contains(concat(" ", @class, " "), " dv-groupview ")][1]')
/** Drags a panel by its tab onto a cell of the compass over another, and holds it there. Gives the box the compass shows. */
export async function aimGuide(source, target, position, scope = 'panel') {
  const page = source.page(), shown = selector => page.locator(selector).filter({ visible: true })
  // Dockview finishes laying out a moved or redocked panel over the next frames; the drag starts where its tab ends up.
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
  const tab = await source.boundingBox(), over = await target.boundingBox()
  await page.mouse.move(tab.x + 20, tab.y + tab.height / 2); await page.mouse.down()
  await page.mouse.move(over.x + over.width / 2 + 95, over.y + over.height / 2, { steps: 5 })
  // Either workspace's.
  await expect(shown('.docking-guides:not([hidden])')).toBeVisible()
  await expect(shown(part.dockingGuideCell)).toHaveCount(9)
  const cell = await shown(`[data-guide-position="${position}"][data-guide-scope="${scope}"]`).boundingBox()
  await page.mouse.move(cell.x + cell.width / 2, cell.y + cell.height / 2, { steps: 3 })
  await expect(shown(part.dockingPreview)).toBeVisible()
  await expect(shown(part.activeDockingGuideCell)).toHaveAttribute('data-guide-position', position)
  return shown(part.dockingPreview).boundingBox()
}
/** The close button on a panel's dock tab, which shows only while the tab does (a group of several panels, or Window › Panel Tabs). */
export const closePaneButton = (page, id) => page.locator('[data-pane-tab][data-pane-workspace="sql"]').getByRole('button', { name: 'Close ' + paneTitles[id], exact: true })
/** The ⋯ button in a panel's own header, which opens the panel's menu. */
export const paneMenuButton = (page, id) => page.getByRole('button', { name: paneTitles[id] + ' Panel Menu', exact: true }).and(page.locator('[data-pane-workspace="sql"]'))
/** SSIS Studio outer DockShell panes, scoped to `[data-pane-workspace="ssis"]`. */
const ssisPaneTitles = { solutionExplorer: 'Solution Explorer', editor: 'SSIS Editor', variables: 'Variables', search: 'Find in Solution', properties: 'Properties', columnLineage: 'Column Lineage' }
/**
 * An SSIS toolbar button that may be folded into its toolbar's More actions menu when the toolbar is narrow
 * (src/renderer/src/ssis-studio/ToolbarOverflow.tsx); found whether shown or folded, for state checks such as toBeEnabled.
 */
export const toolbarAction = (toolbar, name) => toolbar.getByRole('button', { name, exact: typeof name === 'string', includeHidden: true }).first()
/** Clicks an SSIS toolbar button where it is, or through More actions when it is folded. */
export async function clickToolbarAction(toolbar, name) {
  const button = toolbarAction(toolbar, name)
  if (await button.isVisible()) return button.click()
  await toolbar.getByRole('button', { name: 'More Actions', exact: true }).click()
  const label = typeof name === 'string' ? new RegExp('^' + name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?: \\(|$)') : name
  await toolbar.page().getByRole('menu', { name: 'More Actions', exact: true }).locator('[role="menuitem"], [role="menuitemcheckbox"]').filter({ hasText: label }).first().click()
}
export const ssisPane = (page, id) => page.locator(`[data-pane="${id}"][data-pane-workspace="ssis"]`)
/** How a Solution Explorer tree fits its pane, or one `width` pixels wide: the pixels it scrolls sideways, the rows wider than it, the row names cut short, and the buttons that stick out of their row. */
export const ssisTreeFit = (tree, width) => tree.evaluate((el, limit) => {
  const pane = el.parentElement
  if (limit) Object.assign(pane.style, { flex: 'none', height: pane.clientHeight + 'px', width: limit + 'px' })
  const fit = {
    overflow: el.scrollWidth - el.clientWidth,
    wide: [...el.querySelectorAll('[role="treeitem"]')].filter(row => row.scrollWidth > row.clientWidth).map(row => row.textContent),
    cut: [...el.querySelectorAll('.ssis-tree-lbl')].filter(label => label.scrollWidth > label.clientWidth).map(label => label.textContent),
    out: [...el.querySelectorAll('[role="treeitem"] button')].filter(button => {
      const box = button.getBoundingClientRect(), row = button.closest('[role="treeitem"]').getBoundingClientRect()
      return box.top < row.top || box.bottom > row.bottom
    }).map(button => button.getAttribute('aria-label') ?? button.textContent)
  }
  if (limit) for (const property of ['flex', 'height', 'width']) pane.style.removeProperty(property)
  return fit
}, width)
/** What keeps a toolbar's visible buttons from being clicked at their centre, by name, and the pixels it scrolls sideways or takes of its end padding. */
export const toolbarReach = toolbar => toolbar.evaluate(bar => ({
  overflow: Math.max(bar.scrollWidth - bar.clientWidth, (() => {
    const style = getComputedStyle(bar)
    const ends = parent => [...parent.children].flatMap(child => {
      const { display, position } = getComputedStyle(child)
      return display === 'contents' ? ends(child) : display === 'none' || position === 'absolute' || position === 'fixed' ? [] : child.getBoundingClientRect().right
    })
    return Math.ceil(Math.max(...ends(bar)) - bar.getBoundingClientRect().right + parseFloat(style.borderRightWidth) + parseFloat(style.paddingRight) - 0.5)
  })()),
  covered: [...bar.querySelectorAll('button')].filter(button => button.checkVisibility()).filter(button => {
    const box = button.getBoundingClientRect()
    return !button.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2))
  }).map(button => button.getAttribute('aria-label') ?? button.textContent)
}))
/** The rows of an SSIS Toolbox that reach past it or into the row below, by their text. */
export const toolboxRowFaults = toolbox => toolbox.evaluate(pane => {
  const { right } = pane.getBoundingClientRect()
  const rows = [...pane.querySelectorAll('.ssis-toolbox-header, .ssis-toolbox-cat, .ssis-toolbox-subhead, .ssis-toolbox-item, .ssis-toolbox-ext-note')].filter(row => row.checkVisibility())
  const bottom = row => Math.max(...[row, ...row.querySelectorAll('*')].map(inner => inner.getBoundingClientRect().bottom))
  const isPast = row => [row, ...row.querySelectorAll('*')].some(inner => { const box = inner.getBoundingClientRect(); return box.width > 1 && box.right > right + 0.5 && !inner.closest('.ssis-toolbox-name, .ssis-toolbox-desc') })
  return rows.filter((row, index) => isPast(row) || (rows[index + 1] && bottom(row) > rows[index + 1].getBoundingClientRect().top + 0.5)).map(row => row.textContent)
})
/** Where a toolbar's visible controls start and end, and which those are. */
export const toolbarEdges = toolbar => toolbar.evaluate(bar => [...bar.querySelectorAll('button, select')].filter(control => control.checkVisibility()).map(control => {
  const box = control.getBoundingClientRect()
  return [control.getAttribute('aria-label') ?? control.textContent, Math.round(box.left), Math.round(box.right)]
}))
/** The widest gap between two things shown side by side in a toolbar. */
export const widestGap = toolbar => toolbar.evaluate(bar => {
  const boxes = [...bar.children].map(item => item.getBoundingClientRect()).filter(box => box.width)
  return Math.max(0, ...boxes.slice(1).map((box, index) => Math.round(box.left - boxes[index].right)))
})
/** What is wrong with Find in Solution's two rows at each width: anything out of view, covered or cut, too little room for the text, or results that move with the count. */
export const searchDockFaults = (dock, widths) => dock.evaluate((pane, sizes) => {
  const faults = []
  const before = pane.getAttribute('style')
  const bar = pane.querySelector('.ssis-search-toolbar'), row = pane.querySelector('.ssis-search-categories')
  const input = pane.querySelector('.ssis-search-input input'), count = pane.querySelector('.ssis-search-stats')
  for (const width of sizes) {
    pane.style.cssText = `width: ${width}px; min-width: ${width}px`
    const fault = text => faults.push(`${width} px: ${text}`)
    for (const [name, box] of [['toolbar', bar], ['filters', row]]) {
      if (box.scrollWidth > box.clientWidth) fault(`${name} ${box.scrollWidth} wide in ${box.clientWidth}`)
      const items = [...box.querySelectorAll('button, select, input')].map(item => [item.getAttribute('aria-label') || item.textContent, item.getBoundingClientRect()])
      items.forEach(([label, a], index) => {
        if (a.width < 20) fault(`${label} is ${a.width} wide`)
        for (const [other, b] of items.slice(index + 1)) if (Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1) fault(`${label} covers ${other}`)
      })
    }
    const style = getComputedStyle(input), room = input.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight)
    if (room < (width < 400 ? 100 : 40)) fault(`${room} px for the text`)
    if (!count) { fault('no count'); continue }
    if (count.clientWidth < 40 || count.scrollWidth > count.clientWidth + 1) fault(`count ${count.scrollWidth} wide in ${count.clientWidth}`)
    // A result adds the count and, in Find All References, the symbol, however long that is.
    const added = [...row.querySelectorAll('.ssis-pill'), count], symbol = added.length > 1 ? added[0].querySelector('span:last-child').firstChild : undefined
    const text = symbol?.nodeValue
    if (symbol) symbol.nodeValue = '$Project::WarehouseServerNameThatIsLongEnoughToBeCutAnywhere'
    const height = row.offsetHeight
    if (count.scrollWidth > count.clientWidth + 1) fault('count cut beside a long symbol')
    for (const item of added) item.style.display = 'none'
    if (row.offsetHeight !== height) fault(`filters ${row.offsetHeight} high without a result, ${height} with one`)
    for (const item of added) item.style.removeProperty('display')
    if (symbol) symbol.nodeValue = text
  }
  if (before === null) pane.removeAttribute('style')
  else pane.setAttribute('style', before)
  return faults
}, widths)
/** The categories of Find in Solution whose whole names do not show at a width. */
export const shortSearchCategories = (dock, width) => dock.evaluate((pane, size) => {
  const before = pane.getAttribute('style')
  pane.style.cssText = `width: ${size}px; min-width: ${size}px`
  const short = [...pane.querySelectorAll('.ssis-search-cat-pill')].filter(pill => !pill.querySelector('.ssis-search-cat-label').offsetWidth).map(pill => pill.getAttribute('aria-label'))
  if (before === null) pane.removeAttribute('style')
  else pane.setAttribute('style', before)
  return short
}, width)
export const ssisPaneTab = (page, id) => page.locator(`[data-pane-tab="${id}"][data-pane-workspace="ssis"]`)
export const ssisClosePaneButton = (page, id) => page.locator('[data-pane-tab][data-pane-workspace="ssis"]').getByRole('button', { name: 'Close ' + ssisPaneTitles[id], exact: true })
export const ssisPaneMenuButton = (page, id) => page.getByRole('button', { name: ssisPaneTitles[id] + ' Panel Menu', exact: true }).and(page.locator('[data-pane-workspace="ssis"]'))
export const ssisDockEmpty = page => page.locator(`${ssisScope} .dock-empty`)
export const ssisDockingGuides = page => page.locator('.docking-guides[data-pane-workspace="ssis"]:not([hidden])')
export const ssisDocumentTabs = page => page.locator(ssisScope).getByRole('tablist', { name: 'SSIS documents', exact: true })
export const ssisDocumentTab = (page, name) => ssisDocumentTabs(page).getByRole('tab', { name })
export const ssisEditorGroups = page => page.locator(`${ssisScope} .editor-groups .dv-groupview`)
/** The controls of the comparison that are cut off at its right edge, and whether its counts of changes stand on one line in it. */
export const ssisDiffFit = diffView => diffView.evaluate(view => {
  const { right } = view.getBoundingClientRect(), counts = view.querySelector('.ssis-diff-summary-counts').getBoundingClientRect()
  const controls = [...view.querySelectorAll('.ssis-sdiff-header :is(button, select), .ssis-diff-tree-hdr select')]
  return { cut: controls.filter(control => control.getBoundingClientRect().right > right).map(control => control.textContent), countsOnOneLine: counts.right <= right && counts.height < 24 }
})
export const ssisExplorerHeader = page => page.locator(part.ssisExplorerHeader)
export const ssisExplorerFooter = page => page.locator(part.ssisExplorerFooter)
/** Moves a pane through its ⋯ menu: left, right, top, bottom, close, window, main, or tab:<pane>. */
export const movePane = async (page, id, where) => {
  const button = paneMenuButton(page, id)
  await expect(button).toBeVisible()
  await button.click()
  const name = where.startsWith('tab:') ? 'Tab with ' + paneTitles[where.slice(4)] : paneMoves[where]
  if (!name) throw new Error('No panel move ' + where)
  const item = page.getByRole('menu').getByRole('menuitem', { name, exact: true })
  await expect(item).toBeVisible()
  await item.click()
}

// Popout windows: a popout's page holds its panels' tabs, the button that docks them all back, and the panels themselves.
/** A popout window's tabs: the panels it holds. */
export const popoutTabs = page => page.getByRole('tablist', { name: /^Panels in this window: / })
/** A panel's tab in a popout window, which drags back onto the main window. */
export const popoutTab = (page, id) => popoutTabs(page).locator(`[data-popout-tab="${id}"]`)
export const popoutDockButton = page => page.getByRole('button', { name: 'Move Back into Main Window', exact: true })
/** Docks a popout's panels back and waits for its window to close. The button closes its own window, which can go
 *  before Playwright's click returns ("Target page, context or browser has been closed"): that is the click working. */
export async function dockPopoutBack(page) {
  const closed = page.isClosed() ? Promise.resolve() : page.waitForEvent('close', { timeout: 30000 })
  try { await popoutDockButton(page).click() } catch (error) {
    if (!page.isClosed() && !/has been closed/.test(String(error?.message))) { closed.catch(() => {}); throw error }
  }
  await closed
}
export const queryPopoutDockButton = page => page.getByRole('button', { name: 'Move Window Back into Main Window', exact: true })
/** Save Changes: the one question about the unsaved documents a command closes, when there are several. */
export const unsavedDocuments = page => page.getByRole('dialog', { name: 'Save Changes', exact: true })
export const closeWithoutSaving = page => unsavedDocuments(page).getByRole('button', { name: "Don't Save Any", exact: true }).click()
export const queryPopoutDragHandle = page => page.locator(part.queryPopoutDragHandle)
export const editorAreaRoot = page => page.locator(part.editorGroupsRoot)
/** Native input stays with the previous Electron window after a DOM-only focus change. */
export async function focusQueryWindow(application, page) {
  await page.bringToFront()
  const target = await application.browserWindow(page)
  try {
    await target.evaluate(window => { if (!window.isVisible()) window.show(); window.focus(); window.webContents.focus() })
    await expect.poll(() => target.evaluate(window => window.isFocused() && window.webContents.isFocused())).toBe(true)
  } finally { await target.dispose() }
}
/** Test native minimize/restore on a desktop or hide/show on a bare X server with no window manager. */
export async function withHiddenWindow(application, page, check) {
  const handle = await application.browserWindow(page), bare = underXvfb()
  const hidden = () => handle.evaluate((win, bare) => bare ? !win.isVisible() : win.isMinimized(), bare)
  try {
    await handle.evaluate((win, bare) => bare ? win.hide() : win.minimize(), bare)
    await expect.poll(hidden).toBe(true)
    await check(hidden)
  } finally {
    try {
      await handle.evaluate((win, bare) => bare ? win.show() : win.restore(), bare)
      await expect.poll(hidden).toBe(false)
    } finally { await handle.dispose() }
  }
}
/** Move a query and its output through its own tab menu. */
export async function moveQueryToWindow(application, tab) {
  const page = tab.page(), documentId = await documentTabId(tab)
  await tab.click({ button: 'right' })
  const [child] = await Promise.all([application.waitForEvent('window', { timeout: 30000 }),
    openMenus(page).getByRole('menuitem', { name: 'Move into New Window', exact: true }).click()])
  await expect(editorGroupForDocument(child, { id: documentId })).toBeVisible()
  return child
}
/** Docks a query popout window's tabs back into the main window and waits for its OS window to close. */
export async function dockQueryPopoutBack(page) {
  const closed = page.isClosed() ? Promise.resolve() : page.waitForEvent('close', { timeout: 30000 })
  try { await queryPopoutDockButton(page).click() } catch (error) {
    if (!page.isClosed() && !/has been closed/.test(String(error?.message))) { closed.catch(() => {}); throw error }
  }
  await closed
}

// Query output

// With a window, follow the active editor group. Pass a group or an output locator for an independent sibling.
const documentScope = scope => 'mainFrame' in scope ? activeQuerySurface(scope) : scope
/** The shown output of one query. Capture documentTabId before switching focus or moving the document. */
export const outputPane = (scope, { panel, documentId } = {}) => {
  const selector = part.outputPanel + (panel === undefined ? '' : `[data-output-panel="${panel}"]`) + (documentId === undefined ? '' : tabIdSelector(documentId))
  const host = documentId !== undefined && 'mainFrame' in scope ? editorGroupForDocument(scope, { id: documentId }) : documentScope(scope)
  const output = host.getByRole('region', { name: /^Query output — / }).and(host.page().locator(selector))
  // Helpers also accept the output itself, already narrowed to its document and window.
  return output.or(matching(host, selector)).filter({ visible: true })
}
export const outputSash = scope => outputPane(scope).locator('xpath=ancestor::*[contains(concat(" ",normalize-space(@class)," ")," dv-groupview ")][1]').getByRole('separator', { name: /^Resize output/i })
export const outputPosition = scope => outputPane(scope).getByRole('button', { name: /^Toggle output position/i })
export const hideOutput = scope => outputPane(scope).getByRole('button', { name: /^Hide Output/i })
export const showOutput = scope => queryBar(scope).getByRole('button', { name: /show output/i })
export const outputViews = scope => outputPane(scope).getByRole('tablist', { name: /^Query output views/ })
export const outputView = (scope, name) => outputViews(scope).getByRole('tab', named(name))
/** The document's live region stays mounted when its output is hidden. */
export const outputAnnouncer = scope => documentScope(scope).locator(part.outputAnnouncer)
export const outputToolbar = scope => outputPane(scope).getByRole('toolbar', { name: /^Query output — / })
/** The tools above a run's grids (White space, and the result tools that follow). */
export const resultsToolbar = page => outputPane(page).getByRole('toolbar', { name: 'Results tools', exact: true })
/** A comparison's toolbar, above its grid in the grid's frame (sides, ⇄, Layout, Exact text and its live region). */
export const comparisonTools = (page, name) => resultGrid(page, name).locator('xpath=..').getByRole('toolbar', { name: 'Comparison tools', exact: true })
/** Where each control of a comparison's toolbar starts, by its name: none of them moves while a change of it runs. */
export const comparisonControls = tools => tools.getByRole('button').evaluateAll(buttons => buttons.filter(button => button.getClientRects().length > 0).map(button => `${button.dataset.control} ${button.getBoundingClientRect().x.toFixed(1)}`))
/** Draws every comparison's toolbar `width` px wide in place of its pane's width (undefined: as before), so a check reaches the
 *  widths where it folds in any window and with any font. */
export const setComparisonToolsWidth = (page, width) => page.evaluate(value => {
  const sheet = window.variaComparisonWidth ??= new CSSStyleSheet()
  sheet.replaceSync(value === undefined ? '' : `.rg-compare-bar { width: ${value}px; }`)
  if (!document.adoptedStyleSheets.includes(sheet)) document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet]
}, width)
/** The groups a comparison's toolbar has folded away, in order ('' for none). */
export const comparisonToolsFold = tools => tools.evaluate(bar => bar.dataset.fold ?? '')
/** The narrowest a comparison's toolbar shows everything in, once it has room to spare. */
export const comparisonToolsNeed = tools => tools.evaluate(bar => !bar.dataset.fold ? Math.ceil(bar.getBoundingClientRect().width - bar.querySelector('.rg-compare-gap').getBoundingClientRect().width) : undefined)
/** The names of a comparison's sides its toolbar cuts short. */
export const comparisonSidesCut = tools => tools.getByRole('group', { name: 'Sides', exact: true }).locator('.rg-compare-side').evaluateAll(sides => sides.filter(side => side.scrollWidth > side.clientWidth + 1).map(side => side.textContent))
/** The results search box's visible count, and its live region, which says only the settled count. */
export const resultsSearchCount = page => resultsToolbar(page).locator(part.resultsSearchCount)
/** The results toolbar's ⋯ (More results tools) and the menu it opens, which holds every tool of the toolbar. */
export const moreResultsTools = page => resultsToolbar(page).getByRole('button', { name: 'More Results Tools', exact: true })
export const resultsToolsMenu = page => page.getByRole('menu', { name: 'More results tools', exact: true })
/** How the results toolbar sits in its pane: whether its groups fit it (none clipped past its edge, its last inside the
 *  head), the search box's width, and how far it folded (its data-fold words). */
export const resultsToolbarFit = page => resultsToolbar(page).evaluate((tools, selector) => {
  const box = tools.getBoundingClientRect(), head = tools.parentElement.getBoundingClientRect(), last = [...tools.querySelectorAll('button')].filter(button => button.getClientRects().length > 0).at(-1)
  return { fits: tools.scrollWidth <= tools.clientWidth + 0.5 && box.right <= head.right + 0.5 && (!last || last.getBoundingClientRect().right <= box.right + 0.5), search: tools.querySelector(selector).getBoundingClientRect().width, fold: tools.dataset.fold ?? '', rows: Math.round(head.height) }
}, part.resultsSearch)
/** The results search field's placeholder and the room it has: `fits` when the whole placeholder shows in the input. */
export const searchPlaceholderFit = page => resultsToolbar(page).locator(`${part.resultsSearch} input`).evaluate(input => {
  const context = input.ownerDocument.createElement('canvas').getContext('2d')
  context.font = getComputedStyle(input).font
  const text = context.measureText(input.placeholder).width, room = input.clientWidth
  return { fits: text <= room + 0.5, text, room, placeholder: input.placeholder }
})
/** Whether the text typed in the results search shows whole beside its count and Clear. */
export const searchTextFit = page => resultsToolbar(page).locator(`${part.resultsSearch} input`).evaluate(input => {
  const context = input.ownerDocument.createElement('canvas').getContext('2d')
  context.font = getComputedStyle(input).font
  return context.measureText(input.value).width <= input.clientWidth + 1
})
/** Whether an element's contents fit it across, nothing pushed past its right edge (a row of tabs, a caption, a picker row). */
export const fitsAcross = locator => locator.evaluate(element => element.scrollWidth <= element.clientWidth + 1)
export const resultsSearchAnnouncer = page => resultsToolbar(page).getByRole('status')
export const outputStatus = page => outputPane(page).locator(part.outputStatus)
/** The parts of the run summary drawn whole on its one line: the outcome, then its facts. A cut outcome ends in an ellipsis here too. */
export const runSummaryShown = page => outputStatus(page).evaluate(status => {
  const box = status.getBoundingClientRect()
  return [...status.firstElementChild.children].filter(child => { const drawn = child.getBoundingClientRect(); return drawn.bottom <= box.bottom + 1 && drawn.width > 1 && drawn.left >= box.left - 0.5 })
    .map(child => { const outcome = child.querySelector('strong'); return child.textContent.trim() + (outcome && outcome.scrollWidth > outcome.clientWidth + 1 ? '…' : '') })
})
/** The column profile panel beside a run's grids, and one column's card in it. */
export const columnProfile = page => outputPane(page).getByRole('complementary', { name: 'Column profile', exact: true })
export const profileCard = (page, column) => columnProfile(page).getByRole('region', { name: column, exact: true })
/** The cell preview panel beside a run's grids. */
export const cellPreview = page => outputPane(page).getByRole('complementary', { name: 'Cell preview', exact: true })
/** The chip in its bar while a value is pinned; it opens what is pinned and Follow selection. */
export const cellPreviewPinned = page => cellPreview(page).getByRole('button', { name: 'Pinned', exact: true })
/** Find's match count in the cell preview, and whether the first line of the value is clear of Find's box. */
export const cellPreviewFindCount = page => cellPreview(page).locator('.find-widget .matchesCount')
export const cellPreviewFindClear = page => cellPreview(page).evaluate(panel => panel.querySelector('.find-widget').getBoundingClientRect().bottom <= panel.querySelector('.view-line').getBoundingClientRect().top + 1)
/** The match Find is on ("28 of 45"), once it is drawn clear of Find's box and inside the viewer; undefined until then. */
export const cellPreviewMatchShown = page => cellPreview(page).evaluate(panel => {
  const box = panel.querySelector('.find-widget').getBoundingClientRect(), view = panel.querySelector('.monaco-editor').getBoundingClientRect(), match = panel.querySelector('.currentFindMatch')?.getBoundingClientRect()
  return match && match.top >= box.bottom - 1 && match.bottom <= view.bottom + 1 ? panel.querySelector('.find-widget .matchesCount').textContent : undefined
})
/** How tall the pivot builder's scrolling fields are. */
export const pivotFieldsHeight = page => pivotPanel(page).locator('.pivot-body').evaluate(element => element.clientHeight)
/** The pivot builder beside the grids (PivotPanel): its source, row groups, column group and values, then Build Pivot. */
export const pivotPanel = page => outputPane(page).getByRole('complementary', { name: 'Pivot', exact: true })
/** The builder's head facts: how many rows its source has ("100 rows", or "… as sorted and filtered"). */
export const pivotFacts = page => pivotPanel(page).locator('.profile-facts')
/** The builder's source: the name of the result whose group it belongs to ("Result 2"). It follows the focused grid;
 *  there is nothing to pick. */
export const pivotSource = page => pivotPanel(page).getByRole('group', { name: 'Pivot source', exact: true }).locator('.pivot-source')
/** A profile card's figures, label to value ("NULLs" → "20 (20%)"). */
export const profileFigures = card => card.locator('dl > div').evaluateAll(items => Object.fromEntries(items.map(item => [item.querySelector('dt').textContent, item.querySelector('dd').textContent])))
export const outputProgress = scope => outputPane(scope).getByRole('group', { name: 'Output Progress', exact: true })
export async function openOutputProgress(scope) {
  if (!await outputProgress(scope).isVisible()) await outputPane(scope).getByRole('button', { name: 'Output Progress', exact: true }).click()
  await expect(outputProgress(scope)).toBeVisible()
}
export const jobProgress = scope => outputProgress(scope).locator(part.jobProgress)
export const jobNotice = page => outputPane(page).locator(part.jobNotice)
/** The toolbar's strip for an operation over a whole result, by its progress bar ("Sorting Result 1"), its Cancel and its notice. */
export const operationProgress = (page, name) => outputProgress(page).getByRole('progressbar', { name, exact: true })
export const operationCancel = (page, name) => outputProgress(page).getByRole('button', { name, exact: true })
export const operationNotice = page => outputPane(page).locator(part.operationNotice)
export const outputEmpty = page => outputPane(page).locator(part.outputEmpty)
/** A surface's empty view, matched only when it is the states kit's (so a hand-made one fails), and its parts. */
export const emptyState = surface => matching(surface, part.emptyState)
export const explorerEmpty = page => page.locator(part.explorerEmpty)
export const workspaceEmpty = page => page.locator(part.workspaceEmpty)
export const dockEmpty = page => page.locator(part.dockEmpty)
export const emptyStateIcon = view => view.locator(part.emptyStateIcon)
export const emptyStateTitle = view => view.locator(part.emptyStateTitle)
export const emptyStateDetail = view => view.locator(part.emptyStateDetail)
export const primaryAction = view => view.locator(part.primaryAction)
export const explorerFault = page => page.locator(part.explorerFault)
export const copyOutcome = view => view.locator(part.inlineErrorStatus)
export const messages = scope => outputPane(scope).getByRole('log', { name: /^Messages — / })
/** Each visible message and tail line in Monaco (or DOM fallback); an error's differs in its colour. */
export const messageLines = page => messages(page).locator('.view-line, pre')
export const errorMessages = page => messages(page).locator(part.errorMessage)
/** Visible red error text joined in visual order (Monaco splits long/wrapped lines across spans). */
export const errorMessagesText = page => errorMessages(page).evaluateAll(items => {
  const byLine = new Map()
  for (const item of items) {
    const line = item.closest('.view-line') ?? item
    const top = Number.parseFloat(line.style?.top) || 0
    const entry = byLine.get(line) ?? { top, text: '' }
    entry.text += (item.textContent ?? '').replaceAll('\u00a0', ' ')
    byLine.set(line, entry)
  }
  return [...byLine.values()].sort((a, b) => a.top - b.top).map(entry => entry.text).join('')
})
/**
 * CSS for the results grid of the result numbered so ("Result 2"): the grid whose accessible name starts with it
 * ("Result 2 of 3, 5 rows, …"). For code that runs in the page and cannot hold a locator. A result Varia made (a pivot, a
 * diff) is numbered after the query's own; its grid is named for itself ("Differences: Result 1 → Result 2, …"), so it is
 * found by the number it keeps in `data-result-number`.
 */
export const resultGridSelector = (name = 'Result 1', view) => {
  if (!/^Result \d+$/.test(name)) throw new Error(`"${name}" is not a result's number; find its grid with resultGrid.`)
  if (view === undefined) return `${gridPart.root}:is([aria-label^="${name} of "], [data-result-number="${name.slice('Result '.length)}"])`
  if (!resultViews.includes(view)) throw new Error(`"${view}" is not a view of a result; use one of ${resultViews.join(', ')}.`)
  return `${gridPart.root}[data-result-group="${name.slice('Result '.length)}"][data-result-view="${view}"]`
}
/**
 * CSS for the results grid of the result the query named so (a `#Name` marker): the grid whose accessible name starts with
 * the name and then its number ("Open orders, Result 2 of 3, 5 rows, …"). With `number`, only the result numbered so,
 * which tells two results of one name apart. An unnamed result is found by its number (`resultGridSelector`).
 */
export const namedResultGridSelector = (name, number) => {
  if (typeof name !== 'string' || !name) throw new Error(`namedResultGridSelector takes a result's name, not ${JSON.stringify(name)}.`)
  if (number !== undefined && !Number.isInteger(number)) throw new Error(`"${number}" is not a result's number.`)
  const text = `${name}, Result ${number === undefined ? '' : `${number} of `}`.replace(/["\\]/g, '\\$&')
  return `${gridPart.root}[aria-label^="${text}"]`
}
/** A results grid by the name the query gave its result (Tabs or Stacked alike), and by its number when two share it. */
export const namedResultGrid = (scope, name, number) => documentScope(scope).locator(namedResultGridSelector(name, number))
/** Whether a result tab's or a caption's name (the tab or the Collapse button) is cut short by its ellipsis. */
export const nameCut = button => button.locator(part.resultName).evaluate(name => name.scrollWidth > name.clientWidth + 1)
/** Whether a caption's contents fit it (a long name gives way rather than pushing its facts and buttons out), and whether
 *  its name ends in an ellipsis when it has to give way. */
export const captionFits = toggle => toggle.locator('xpath=..').evaluate((caption, selector) => {
  const name = caption.querySelector(selector), style = getComputedStyle(name)
  return { fits: caption.scrollWidth <= caption.clientWidth + 1, ellipsis: style.textOverflow === 'ellipsis' && style.overflow === 'hidden' }
}, part.resultName)
/** The buttons after a caption's facts and filters (Update, Save, Close) that would run past its edge at `width` px, by
 *  name. The width is set for the measurement alone, so no pane has to be dragged to it. */
export const captionButtonsCut = (toggle, width) => toggle.locator('xpath=..').evaluate((caption, { width, about }) => {
  caption.style.width = `${width}px`
  try {
    const { right } = caption.getBoundingClientRect()
    return [...caption.querySelectorAll(`${about} ~ button`)].filter(button => button.getBoundingClientRect().right > right + 0.5).map(button => button.getAttribute('aria-label'))
  } finally { caption.style.width = '' }
}, { width, about: part.resultAbout })
/** What a caption draws at each of `widths` (px), set for the measurement alone: whether its name and its filters' words are
 *  cut, the facts drawn, and the px its facts hold without drawing one. */
export const captionAt = (toggle, widths) => toggle.locator('xpath=..').evaluate((caption, { widths, part }) => {
  const cut = element => element.scrollWidth > element.clientWidth + 1, facts = caption.querySelector(part.resultFacts)
  try {
    return widths.map(width => {
      caption.style.width = `${width}px`
      const box = facts.getBoundingClientRect()
      const drawn = [...facts.children].filter(fact => { const { top, width } = fact.getBoundingClientRect(); return width > 0 && top < box.top + box.height / 2 }).map(fact => fact.textContent).join('')
      return { width, nameCut: cut(caption.querySelector(part.resultName)), wordsCut: [...caption.querySelectorAll(part.resultFilterText)].some(cut), drawn, blank: drawn ? 0 : Math.round(box.width) }
    })
  } finally { caption.style.width = '' }
}, { widths, part: { resultFacts: part.resultFacts, resultName: part.resultName, resultFilterText: part.resultFilterText } })
/** Tabs through a caption's filter buttons at `width` px from its Collapse button: each button that is not wholly within the
 *  filters' part of the row while it has the focus, by name, then how far that part stays scrolled once focus leaves it. */
export const tabThroughFilters = async (toggle, width) => {
  const caption = toggle.locator('xpath=..'), filters = caption.locator(part.resultFilters), page = toggle.page()
  await caption.evaluate((element, width) => { element.style.width = `${width}px` }, width)
  try {
    await toggle.focus()
    const count = await filters.getByRole('button').count(), hidden = []
    for (let at = 0; at < count; at++) {
      await page.keyboard.press('Tab')
      hidden.push(...await filters.evaluate(group => {
        const button = group.ownerDocument.activeElement, box = button.getBoundingClientRect(), room = group.getBoundingClientRect()
        return group.contains(button) && box.left >= room.left - 1 && box.right <= room.right + 1 ? [] : [button.getAttribute('aria-label') ?? button.textContent]
      }))
    }
    const scrolled = await filters.evaluate(group => group.scrollLeft)
    await page.keyboard.press('Tab')
    return { hidden, scrolled: scrolled > 0, after: await filters.evaluate(group => group.scrollLeft) }
  } finally { await caption.evaluate(element => { element.style.width = '' }) }
}
/** A caption's facts by the Collapse button that names it ("Result 1 · 20 rows · 2 columns" for a named result). */
export const resultFacts = toggle => toggle.locator('xpath=..').locator(part.resultFacts)
/** The views a group can show: its Table (`plan` when the result is a SQL-returned plan set) and its Pivot. */
const resultViews = ['table', 'pivot', 'plan']
/**
 * A results grid by its entry's name, as the user reads it: "Result 2" is the grid whose accessible name starts with it;
 * any other name ("Pivot of Result 1") is the grid under the caption that carries it. A grid has no place to be found
 * by: results come and go around it, and their ids come from one backend counter no script can predict. `scope` is a
 * page or a locator. Two results under one caption name (two comparisons of the same pair) match two grids, which a strict
 * locator refuses: name those by their number.
 *
 * With `view`, the name is a group's ("Result 2", an original result) and the grid is that group's view: 'table' (its
 * Table), 'pivot' (its Pivot, wherever it was numbered) or 'plan' (a plan set's grid). Without it, "Result N" is whichever
 * grid carries that number, which for an original result is its Table.
 */
export const resultGrid = (scope, name = 'Result 1', view) => {
  if (typeof name !== 'string') throw new Error(`resultGrid takes a result's name ("Result 2"), not ${JSON.stringify(name)}.`)
  scope = documentScope(scope)
  if (view !== undefined) return scope.locator(resultGridSelector(name, view))
  if (/^Result \d+$/.test(name)) return scope.locator(resultGridSelector(name))
  // The caption is looked for inside each stack item, so its locator starts at the page, not at `scope`.
  const page = typeof scope.page === 'function' ? scope.page() : scope
  return scope.locator(part.resultItem).filter({ has: page.getByRole('button', { name, exact: true }) }).locator(gridPart.root)
}
export const anyResultGrid = page => documentScope(page).locator(gridPart.root)
/** The hidden grid retains its dimensions, but neither it nor an explicitly visible sort button may receive a pointer. */
export const inactiveGridState = grid => grid.evaluate((node, sortButton) => {
  const layer = node.closest('[inert]'), doc = node.ownerDocument
  const box = node.getBoundingClientRect()
  const hit = [node, ...node.querySelectorAll(sortButton)].some(target => {
    const rect = target.getBoundingClientRect()
    if (!rect.width || !rect.height) return false
    return layer?.contains(doc.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2))
  })
  return { retainsSize: box.width > 0 && box.height > 0, inert: !!layer?.inert, opacity: layer && doc.defaultView.getComputedStyle(layer).opacity, hit }
}, gridPart.sortButton)
/** The entry key a result's grid shows: a slot keeps it when its result is replaced (a Pivot built again). */
export const resultEntryKey = grid => grid.getAttribute('data-result-entry')
/** The stored result a grid shows (its backend result id), as results.visibility names it. */
export const resultIdOf = async grid => Number(await grid.getAttribute('data-result-id'))
export const gridCell = (grid, row, column) => grid.locator(gridCellSelector(row, column))
/** A results grid drawn transposed (its columns as rows): `matching(resultGrid(page), transposedGridSelector)` says whether one is. */
export const transposedGridSelector = `${gridPart.root}[data-orientation="transposed"]`
/** The cell of a transposed grid that shows the result's `row` and `column`, both from 0. */
export const transposedCell = (grid, row, column) => grid.locator(transposedCellSelector(row, column))
/** The row header a screen reader reads for the result's `column` (from 0) in a transposed grid: the column's name. The
 *  name drawn in the frozen first column is `gridPart.nameCell`, found by its text. */
export const transposedName = (grid, column) => grid.locator(`${gridPart.row}[aria-rowindex="${column + 2}"] > ${gridPart.rowHeader}`)
/** Whether a locator's element also matches a part's selector, for the drawn states (`gridPart.linkCell`). */
export const matching = (locator, selector) => locator.and(locator.page().locator(selector))
/** A set's caption Collapse button, named by the set ("Result 2", "Pivot of Result 1"). */
export const resultToggle = (page, name = 'Result 1') => outputPane(page).getByRole('button', { name, exact: true })
/** A view's caption close button, named by the view ("Close Result 2", "Close Pivot of Result 1"): a Table's closes its
 *  group (its Pivot too), a Pivot's or a comparison's that view alone. */
export const resultClose = (page, name = 'Result 1') => outputPane(page).getByRole('button', { name: 'Close ' + name, exact: true })
/** The Messages strip's line under the results, drawn "Messages · 2 · no errors" and named "Messages, 2 messages, no errors",
 *  a button that opens and closes it. */
export const messagesStrip = page => outputPane(page).getByRole('button', { name: /^Messages, [\d,]+ messages?, / })
/** Whether the open strip shows the whole of a line of its messages. */
export const messagesStripShows = (page, text) => outputPane(page).locator('[data-messages-strip]').evaluate((strip, text) => {
  const view = strip.querySelector('.monaco-editor').getBoundingClientRect()
  return [...strip.querySelectorAll('.view-line')].some(line => {
    const box = line.getBoundingClientRect()
    return line.textContent.replaceAll('\u00a0', ' ') === text && box.top >= view.top - 1 && box.bottom <= view.bottom + 1
  })
}, text)
/** The divider over an open Messages strip. */
export const messagesSash = page => outputPane(page).getByRole('separator', { name: 'Resize messages', exact: true })
/** The Execution plan view's unified graph and its accessible operator outline. */
export const planViewer = page => documentScope(page).getByRole('region', { name: 'Execution plan viewer', exact: true })
/** The output header's chip that names how the estimate was compiled; it opens the popover that explains and changes it. */
export const estimateChip = page => outputPane(page).getByRole('button', { name: /^Estimated · / })
export const estimateDetails = page => page.getByRole('dialog', { name: 'How this plan was estimated', exact: true })
export const planCanvas = page => planViewer(page).getByRole('region', { name: 'Query plan canvas', exact: true })
/** The stack's splitters, each named by the result above it ("Resize Result 2", "Resize Open orders"). */
export const resultSplitters = page => outputPane(page).locator(part.resultStack).getByRole('separator', { name: /^Resize / })

// Results as tabs (queryResults.grid.layout = tabs): a row of result and comparison tabs, the selected result's view tabs.

/** The row of result and comparison tabs, and one tab in it by its name ("Result 2", "Differences: Result 1 → Result 2"). */
export const resultTabs = page => outputPane(page).getByRole('tablist', { name: 'Results and comparisons', exact: true })
export const resultTab = (page, name) => resultTabs(page).getByRole('tab', named(name))
/** The selected result's view tabs ("Views of Result 2"), and one by its name: Table, Plan set, or "Pivot of Result 2". */
export const viewTabs = page => outputPane(page).getByRole('tablist', { name: /^Views of / })
export const viewTab = (page, name) => viewTabs(page).getByRole('tab', { name, exact: true })
/** A tab's close button ("Close Result 2", "Close Pivot of Result 2"): a result's closes its Table and Pivot. */
export const tabClose = (page, name) => outputPane(page).locator(part.resultTabs).getByRole('button', { name: 'Close ' + name, exact: true })
/** The tab panel that holds the selected view's grid. */
export const resultTabPanel = page => outputPane(page).locator(part.resultTabs).getByRole('tabpanel')
/** How the Tabs layout folded its rows of tabs in a short pane: '' both rows, 'one' or 'none' (tabsFold). */
export const resultTabsFold = page => outputPane(page).locator(part.resultTabs).evaluate(root => root.dataset.fold ?? '')
/** The button at the end of the result tabs that counts those not in view and opens the overflow picker. */
export const resultsOverflow = page => outputPane(page).getByRole('button', { name: /^All results, views and comparisons; [\d,]+ not shown as tabs$/ })
/** The overflow picker (Go to Result…), its filter box, and one of its rows by its name ("Result 3, Table", "Pivot of Result 3"). */
export const resultsPicker = page => page.getByRole('dialog', { name: 'Go to Result', exact: true })
export const resultsPickerFilter = page => resultsPicker(page).getByRole('combobox', { name: 'Filter Results, Views and Comparisons', exact: true })
export const resultsPickerOption = (page, name) => resultsPicker(page).getByRole('option', { name, exact: true })

// Live grids (LiveGridPane): a grid its owner names, in a frame with the overlay, the error strip and the new-rows button.

/** A live grid's own grid by the name its owner gives it, which its label starts with ("Sessions, 12 rows, 9 columns"),
 *  for page code. */
export const liveGridSelector = name => `[role="grid"]:is([aria-label="${name}"], [aria-label^="${name}, "])`
const escaped = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
export const liveGrid = (page, name) => page.getByRole('grid', { name: new RegExp(`^${escaped(name)}(?:, |$)`) })
export const liveGridFrame = (page, name) => page.locator(part.liveGrid).filter({ has: liveGrid(page, name) })
/** A live grid's place: how far down it is, and the first cell of each row that is whole between its header and its lower edge, in order. */
export const liveGridView = grid => grid.evaluate((element, selectors) => {
  const scroller = element.querySelector(selectors.scroller), box = scroller.getBoundingClientRect(), top = element.querySelector(selectors.head).getBoundingClientRect().bottom, bottom = box.top + scroller.clientHeight
  const rows = [...element.querySelectorAll(selectors.row)].filter(row => row.style.display !== 'none' && row.hasAttribute('aria-rowindex')).map(row => ({ row, box: row.getBoundingClientRect() }))
    .filter(({ box }) => box.top >= top - 0.5 && box.bottom <= bottom + 0.5).sort((a, b) => a.box.top - b.box.top)
  return { scrollTop: scroller.scrollTop, rows: rows.map(({ row }) => [...row.querySelectorAll(selectors.cell)].find(cell => cell.style.display !== 'none' && cell.getAttribute('aria-colindex') === '2')?.textContent) }
}, { scroller: gridPart.scroller, head: gridPart.head, row: gridPart.row, cell: gridPart.cell })
/** How wide a grid's column is, and how far its end is from the end of the room the grid has (negative while it runs past it), in px. */
export const gridColumnPlace = (grid, name) => grid.evaluate((element, [selectors, name]) => {
  const scroller = element.querySelector(selectors.scroller), end = scroller.getBoundingClientRect().left + scroller.clientWidth
  const header = [...element.querySelectorAll(selectors.header)].find(item => item.style.display !== 'none' && item.querySelector(selectors.name)?.textContent === name)
  if (!header) return undefined
  const box = header.getBoundingClientRect()
  return { width: Math.round(box.width), short: Math.round(end - box.right) }
}, [{ scroller: gridPart.scroller, header: gridPart.columnHeader, name: gridPart.columnName }, name])
/** What the frame says over the rows once they are gone (stopped, lost). */
export const liveGridOverlay = frame => frame.locator(gridPart.overlay)
/** The error strip under the rows: a failed copy, rows that could not be drawn or loaded. */
export const liveGridStrip = frame => frame.locator(gridPart.strip)
/** The "n new rows · Jump to latest" button of a log scrolled up from its tail. */
export const liveGridNewRows = frame => frame.getByRole('button', { name: /new rows? · Jump to latest$/ })

// Local grids (LocalGrid): a table the renderer holds (a Peek list, a Properties table) in the results grid, named by its owner.

export const localGrid = (page, name) => page.getByRole('grid', { name: new RegExp(`^${escaped(name)}(?:, |$)`) })
/** Its frame: the strip (a truncation, a failed copy, a save) and the overlay an empty table's words show in. `scope` is the
 *  page or a locator (a document) to look in; the grid it holds is matched from the page, as `has` resolves inside the frame. */
export const localGridFrame = (scope, name) => scope.locator(part.localGrid).filter({ has: localGrid(typeof scope.page === 'function' ? scope.page() : scope, name) })

// Object Explorer

export const explorerToolbar = page => page.getByRole('toolbar', { name: 'Object Explorer toolbar', exact: true })
export const explorerFilterToolbar = page => page.getByRole('toolbar', { name: 'Object Explorer filter and view toolbar', exact: true })
export const explorerTree = page => page.getByRole('tree', { name: 'Object Explorer', exact: true })
/** The servers: the tree's first level. */
export const serverRows = page => explorerTree(page).locator('[role="treeitem"][aria-level="1"]')
/** The row a dragged server's drop line is drawn on (its data-drop says above or below it); none while no line shows. */
export const explorerDropLine = page => explorerTree(page).locator('[role="treeitem"][data-drop]')
/** Offline roots may name a concise recovery reason and their environment after Disconnected. */
export const lostServerRows = page => serverRows(page).and(explorerTree(page).getByRole('treeitem', { name: /\(Disconnected(?: · [^)\r\n]{1,80})?\)(?:, [^\r\n]{1,256})?$/ }))
export const explorerLabel = row => row.locator(part.explorerLabel)
/** A row's whole name, which a server's label may show without its domain. */
export const explorerName = row => explorerLabel(row).evaluate(label => label.dataset.name ?? label.textContent)
export const explorerSublabel = row => row.locator(part.explorerSublabel)
export const itemCount = row => row.locator(part.explorerCount)
export const connectionDot = row => row.locator(part.explorerDot)
/** A row's live status chips, in order; each one's text is its whole label ("RESTORING 42 %", "2 Agent jobs"). */
export const statusChips = row => row.locator(`${part.explorerChips} ${part.statusPill}`)
/** The server rows marked as the active query's server (at most one). */
export const activeServerRows = page => serverRows(page).filter({ has: page.locator(part.explorerActive) })
export const explorerSearchBox = page => page.getByRole('searchbox', { name: 'Search in Object Explorer', exact: true })
export const explorerSearchField = page => page.locator(part.explorerSearchField)
/** Object Explorer's search hits, the options of its results list. */
export const explorerSearchHits = page => page.locator(part.explorerSearch).getByRole('listbox', { name: 'Search Results', exact: true }).getByRole('option')
/** The hit Enter in the box revealed last. */
export const explorerSearchCurrent = page => page.locator(part.explorerSearch).getByRole('listbox', { name: 'Search Results', exact: true }).getByRole('option', { selected: true })
/** The Search Objects tab's box, its hits (the options of its results list), and the selected hit. */
export const objectSearchBox = page => page.locator(part.objectSearchTab).getByRole('searchbox', { name: 'Search Objects', exact: true })
/** The Search Objects tab's server picker (shown with several servers): a server, or All servers. */
export const objectSearchServer = page => page.locator(part.objectSearchTab).getByRole('combobox', { name: 'Server', exact: true })
/** The server picker's options while it is open (its listbox, named Server too): each named by its server, environment and results. */
export const objectSearchServerOptions = page => page.locator(part.objectSearchTab).getByRole('listbox', { name: 'Server', exact: true }).getByRole('option')
/** An All servers search's hits on one server: a list of their own, named by the server. */
export const objectSearchGroup = (page, server) => page.locator(part.objectSearchTab).getByRole('listbox', { name: `Results on ${server}`, exact: true })
export const objectSearchHits = page => page.locator(part.objectSearchTab).getByRole('listbox', { name: 'Results', exact: true }).getByRole('option')
export const objectSearchSelected = page => page.locator(part.objectSearchTab).getByRole('listbox', { name: 'Results', exact: true }).getByRole('option', { selected: true })
/** The Search Objects tab's own summary status line (`role="status"`). */
export const objectSearchSummary = page => page.locator(part.objectSearchTab).locator(part.objectSearchSummary)
/** The Search Objects tab's index lines: what the index holds, then (when its memory ran out) what to do about it. */
export const objectSearchIndexLines = page => page.locator(part.objectSearchTab).locator(part.objectSearchIndex)
/** Object Explorer's search band's index line, shown while a build runs or the index leaves something out. */
export const explorerSearchIndexLine = page => page.locator(part.explorerSearch).locator(`:scope > .object-search-query > ${part.objectSearchIndex}`)
export const explorerSearchSplitter = page => page.locator(part.explorerSearch).getByRole('separator', { name: 'Resize search results', exact: true })
export const explorerSearchToggle = (page, name) => page.locator(part.explorerSearch).getByRole('button', { name, exact: true })
export const explorerSearchOptions = page => page.locator(part.explorerSearch).getByRole('button', { name: /^Search options/ })
export const explorerSearchTypes = page => page.locator(part.explorerSearch).getByRole('button', { name: /^Object types:/ })
export const explorerSearchPopover = (page, name) => page.locator(part.explorerSearch).getByRole('dialog', { name, exact: true })
export const explorerSearchCheck = (page, name) => page.locator(part.explorerSearch).getByRole('checkbox', { name, exact: true })
/** View Dependencies' dialog (Object Dependencies) for an object, its tree, and a node by its name (its type or why it is a leaf follows a comma). */
export const dependenciesDialog = (page, name) => page.getByRole('dialog', { name: `Object Dependencies - ${name}`, exact: true })
export const dependenciesTree = dialog => dialog.getByRole('tree', { name: 'Dependencies', exact: true })
export const dependencyNode = (dialog, name) => dependenciesTree(dialog).getByRole('treeitem', { name: new RegExp('^' + escaped(name) + '(,|$)') })
/** A hit's name marked as an approximate (Fuzzy Match) match. */
export const searchHitApproximate = hit => hit.locator('mark[data-approximate]')
export const explorerSearchTypeSummary = page => page.locator(part.explorerSearch).locator('.object-search-chosen-types')
export const explorerFooter = page => page.locator(part.explorerFooter)
export const explorerFreshness = page => explorerFooter(page).locator(part.explorerFreshness)
export const explorerFreshnessScope = page => explorerFooter(page).locator(part.explorerFreshnessScope)
export const explorerServerCount = page => explorerFooter(page).locator(part.explorerServers)
/** The footer's word on Object Explorer's own live views ("Live status slowed to 6 s", "Live status waiting"); absent while they keep up. */
export const explorerLiveStatus = page => explorerFooter(page).getByRole('status')
/** A row's chips drawn faded because their view waits for a live slot (they show its last read). */
export const waitingChips = row => row.locator(`${part.explorerChips}[data-waiting]`)
export const staleBadge = scope => scope.locator(part.staleBadge)
/** The inline Rename box (F2) in a row. */
export const renameBox = page => explorerTree(page).getByRole('textbox', { name: /^Rename / })
/** Right-clicks the schema before the Rename box's input. */
export const openRenameSchemaMenu = (page, schema) => explorerTree(page).locator(part.explorerRename).getByText(schema, { exact: true }).click({ button: 'right' })

// Dialogs

/** One choice of the Connect dialog's Server type: 'SQL Server' or 'BigQuery'. */
export const serverTypeChoice = (dialog, name) => dialog.getByRole('radiogroup', { name: 'Server Type', exact: true }).getByRole('radio', { name, exact: true })
/** The Connect dialog's Error details expander under a failed connect, or under the database note (Load databases). */
export const connectErrorDetails = dialog => dialog.locator(`${part.connectFailure} details`)
export const databaseErrorDetails = dialog => dialog.locator('[role="status"] + details')
/** The Connect dialog's failure box, and its sentence and note (the note is read with the sentence and lines up with it). */
export const connectFailure = dialog => dialog.locator(part.connectFailure)
export const connectFailureSentence = dialog => connectFailure(dialog).locator(part.inlineErrorMessage)
export const connectFailureNote = dialog => connectFailure(dialog).locator(part.inlineErrorNote)
/** The outcome line of the Connect failure's Copy details. */
export const connectFailureCopyStatus = dialog => connectFailure(dialog).locator(part.inlineErrorStatus)
/** What shows at Connect while it works or after it: busy, notices and the failure. */
export const connectOutcome = dialog => dialog.locator(part.connectOutcome)
/** An object dialog's Connection and Progress boxes (Delete Object, Database Properties). */
export const objectDialogConnection = dialog => dialog.getByRole('region', { name: 'Connection', exact: true })
export const objectDialogProgress = dialog => dialog.getByRole('region', { name: 'Progress', exact: true }).getByRole('status')
export const objectDialogWarnings = dialog => dialog.getByRole('list', { name: 'Warnings', exact: true }).getByRole('listitem')
/** Delete Object's list of the database users mapped to a login (D4c): one item per user, then "…and n more". */
export const objectDialogMappedUsers = dialog => dialog.getByRole('list', { name: 'Database users mapped to this login', exact: true }).getByRole('listitem')
/** The icons of Delete Object's warnings, named by kind: Error (why OK is greyed), Warning (what fails the DROP) and Note. */
export const objectDialogWarningIcons = dialog => dialog.getByRole('list', { name: 'Warnings', exact: true }).getByRole('img')
/** An object dialog's Steps panel: one item per step, its state words first ("Done: "). */
export const objectDialogStepItems = dialog => dialog.getByRole('list', { name: 'Steps', exact: true }).getByRole('listitem')
/** Delete Object's grid of the sessions using a database (D3d): its body rows, and the disclosure that shows it. */
export const objectDialogSessions = dialog => dialog.getByRole('table', { name: 'Sessions using the database', exact: true }).locator('tbody').getByRole('row')
export const objectDialogSessionsToggle = dialog => dialog.getByRole('button', { name: /^Sessions using / })
/** An object dialog's page tabs, where the dialog is narrow ("Select a page" is then a tablist), and the page it shows. */
export const objectDialogTabs = dialog => dialog.getByRole('tablist', { name: 'Select a page', exact: true }).getByRole('tab')
export const objectDialogPage = dialog => dialog.locator(part.objectDialogPage)
export const objectDialogBody = dialog => dialog.locator('.object-dialog-body')
/** Where a one-page object dialog's parts are, top and height: its page's captions, notes and table cells, then the Connection and Progress line, its texts, and the footer. */
export const objectDialogPlaces = dialog => dialog.evaluate(form => [form, ...form.querySelectorAll(':is(.object-dialog-page, .object-dialog-side) :is(.object-dialog-caption, .object-dialog-note, th, td, dt, dd), .object-dialog-side, .dialog-footer')]
  .map(element => { const { top, height } = element.getBoundingClientRect(); return [/^T[DH]$/.test(element.tagName) ? element.tagName : element.className || element.textContent, Math.round(top * 10) / 10, Math.round(height * 10) / 10].join(' ') }))
/** A masked password input by its label (New Login's Password and Confirm password): password inputs have no textbox role. */
export const passwordField = (scope, label) => scope.locator('input[type="password"]').and(scope.getByLabel(label, { exact: true }))

// A centered line box can still paint the letters too low. Measure one capital height above the text baseline.
export async function expectChoiceAlignment(choice) {
  const { gap, offset } = await choice.evaluate(input => {
    const caption = input.nextElementSibling
    if (!caption) throw new Error('Missing choice caption')
    const capital = input.ownerDocument.createElement('span')
    capital.style.cssText = 'display:inline-block; vertical-align:baseline; width:0; height:1cap'
    caption.prepend(capital)
    try {
      const text = capital.getBoundingClientRect()
      const box = input.getBoundingClientRect()
      return { gap: text.left - box.right, offset: Math.abs(text.top + text.height / 2 - box.top - box.height / 2) }
    } finally {
      capital.remove()
    }
  })
  expect(gap, 'space between the control and its caption').toBeGreaterThanOrEqual(4)
  expect(offset, 'control and capital letters share a vertical center').toBeLessThanOrEqual(0.5)
}
/**
 * For layout checks: puts a Steps panel of `count` done steps, marked up as StepsPanel draws one, in the dialog's column
 * as a long run lists them, and returns a function that removes it. Remove it before the dialog renders again.
 */
export async function addObjectDialogSteps(dialog, count) {
  await dialog.evaluate((form, [steps, selectors]) => {
    const element = (tag, className, text) => { const node = document.createElement(tag); if (className) node.className = className; if (text) node.textContent = text; return node }
    const section = element('section', selectors.steps)
    section.dataset.smokeSteps = ''
    section.setAttribute('aria-labelledby', 'smoke-steps-caption')
    const caption = section.appendChild(element('div', selectors.caption, 'Steps'))
    caption.id = 'smoke-steps-caption'
    const list = section.appendChild(element('ol', selectors.list))
    for (let index = 0; index < steps; index++) list.appendChild(element('li')).appendChild(element('span', selectors.text, `Step ${index + 1} of a long run`))
    form.querySelector(selectors.main).insertBefore(section, form.querySelector(selectors.page))
  }, [count, Object.fromEntries(Object.entries({ main: part.objectDialogMain, page: part.objectDialogPage, steps: part.objectDialogSteps, caption: part.objectDialogCaption, list: part.stepList, text: part.stepListText })
    .map(([key, selector]) => [key, key === 'main' || key === 'page' ? selector : selector.slice(1)]))])
  return () => dialog.evaluate(form => form.querySelector('[data-smoke-steps]')?.remove())
}
/**
 * Whether an Attach Databases path cell shows its whole file name: its box is as wide as its text is laid out (scrollWidth
 * rounds, and a box a fraction of a pixel narrower already draws an ellipsis) and inside the cell's content box.
 */
export const attachFileNameShown = cell => cell.evaluate((td, selector) => {
  const name = td.querySelector(selector)
  if (!name) return false
  const range = document.createRange()
  range.selectNodeContents(name)
  const text = range.getBoundingClientRect().width, own = name.getBoundingClientRect(), box = td.getBoundingClientRect()
  return own.width > 0 && own.width >= text - 0.01 && own.right <= box.right - parseFloat(getComputedStyle(td).paddingRight) + 0.01
}, part.pathTextName)
/** Whether a text input shows the end of its value (an Attach Databases path's file name) rather than its start. */
export const inputShowsEnd = input => input.evaluate(element => element.scrollLeft + element.clientWidth >= element.scrollWidth - 1)
/**
 * A dialog window (Tools › Options, Help › About): the page of the window that shows the dialog named `name`. Those dialogs
 * open in OS windows of their own (popouts/DialogWindow.tsx), each a page of the application; where main refuses the
 * window, the dialog shows over the main window and that page is returned.
 */
export async function dialogWindow(application, name, timeout = 15000) {
  let found
  await expect.poll(async () => {
    for (const candidate of application.windows()) {
      if (candidate.isClosed()) continue
      if (await candidate.getByRole('dialog', named(name)).count().catch(() => 0)) { found = candidate; return true }
    }
    return false
  }, { timeout }).toBe(true)
  return found
}
/** Presses `key` in a dialog's view or target locator where it closes the dialog: its window may close on the key going down, before the key comes up. */
export const pressToClose = (target, key) => ('keyboard' in target
  ? target.keyboard.press(key).catch(error => { if (!target.isClosed()) throw error })
  : target.press(key).catch(error => { if (!target.page().isClosed()) throw error }))
/** Clicks `target`, a button that closes its dialog window: the window may close before Playwright finishes the click. */
export const clickToClose = target => target.click().catch(error => { if (!target.page().isClosed()) throw error })
/** Waits until the dialog window `view` has closed or, where the dialog showed over the main window, the dialog named `name` is gone. */
export const dialogClosed = (view, name, options) => expect.poll(async () => view.isClosed() || (!view.url().startsWith('about:') && !(await view.getByRole('dialog', named(name)).count().catch(() => 0))), options).toBe(true)
/** Waits for the Connect dialog's OS window (or overlay fallback) and returns `{ window, dialog }` after connections finish loading. */
export async function connectDialogWindow(application, timeout = 15000) {
  const window = await dialogWindow(application, 'Connect', timeout)
  const dialog = window.getByRole('dialog', { name: 'Connect', exact: true })
  await expect(dialog).toBeVisible()
  await expect(dialog.getByText('Loading saved connections…')).toHaveCount(0)
  return { window, dialog }
}
/** Submits Connect inside its dialog window and waits for that window (or overlay) to close. */
export async function submitConnect(window, dialog, options) {
  await clickToClose(dialog.getByRole('button', { name: 'Connect', exact: true }))
  await dialogClosed(window, 'Connect', options)
}
/** An Options form page's sections (role group, named by their headings) and the fields and lists of its control column. */
export const optionsSection = (dialog, name) => optionsForm(dialog).getByRole('group', named(name))
export const optionsControls = dialog => optionsForm(dialog).locator('input[type="number"], select, input[role="switch"]')
/** The Options dialog's page heading (Query Execution › SQL Server › General), notes, form and description pane. */
export const optionsHeading = dialog => dialog.getByRole('heading', { level: 3 })
export const formattingRule = (dialog, name) => dialog.locator(part.formattingRule).filter({ has: dialog.page().getByText(name, { exact: true }) })
export const formattingInfo = rule => rule.locator(part.formattingInfo)
export const formattingControls = rule => rule.locator(part.formattingControls)
export const optionsNotes = dialog => dialog.locator(part.optionsNote)
/** The scrolling side of Options beside the page tree. */
export const optionsPage = dialog => dialog.locator(part.optionsPage)
/** The left edges a page's controls start on: one, unless a control is out of its column. */
export const optionsControlStarts = dialog => optionsForm(dialog).locator('.options-row-controls > :first-child').evaluateAll(controls => [...new Set(controls.map(control => Math.round(control.getBoundingClientRect().left)))])
export const optionsForm = dialog => dialog.locator(part.optionsForm)
export const optionsDescription = dialog => dialog.locator(part.optionsDescription)
/** Options › Environment › Shortcuts: the table of commands' shortcuts, a command's first row, its inspector, and the page's sheets. */
export const shortcutsTable = dialog => dialog.getByRole('grid', { name: 'Shortcuts', exact: true })
/** A command's first row in the table, by its title. */
export const shortcutsRow = (dialog, title) => shortcutsTable(dialog).getByRole('row').filter({ has: dialog.page().getByText(title, { exact: true }) }).first()
/** The box of a shared search field, which carries its height, corners and focus ring; `input` is its text field. */
export const searchFieldOf = input => input.locator('xpath=ancestor::*[contains(concat(" ", normalize-space(@class), " "), " search-field ")][1]')
export const shortcutsSearch = dialog => dialog.getByRole('searchbox', { name: 'Search Shortcuts', exact: true })
export const shortcutsInspector = (dialog, title) => dialog.getByRole('region', { name: `Shortcuts for ${title}`, exact: true })
/** A query's own prompt (cost, safety or Run Mode), over its editor in whichever window holds it: named
 *  "<query>: <title>", so prompts in several queries can be told apart. */
export const queryPrompt = (target, title) =>
  target.getByRole('dialog', { name: new RegExp(`^.+: ${title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`) })
/** A query's BigQuery cost prompt (`queryPrompt`). */
export const queryCostPrompt = (target, title = 'Run this query?') => queryPrompt(target, title)
/** A query's safety confirmation (`queryPrompt`). */
export const querySafetyPrompt = (target, title = 'Confirm Production Execution') => queryPrompt(target, title)
/** Whether the browser's own page-wide selection, which highlights labels, is there. Its text can be empty: the labels are `user-select: none`. */
export const pageSelected = target => target.evaluate(() => {
  const selection = getSelection(), around = selection.rangeCount ? selection.getRangeAt(0).commonAncestorContainer : undefined
  return selection.type === 'Range' && !(around.nodeType === 1 ? around : around.parentElement)?.closest('.monaco-editor')
})
/** The accessible name of a query's BigQuery cost prompt (`queryCostPrompt`). */
export const queryCostPromptName = prompt => prompt.evaluate(form => (form.getAttribute('aria-labelledby') ?? '').split(/\s+/).map(id => form.ownerDocument.getElementById(id)?.textContent ?? '').join(' ').trim())
/** A sheet over the page (Reset All, Import, a conflict): a dialog, or an alert dialog when it refuses. */
export const shortcutsSheet = (dialog, title) => {
  const scope = typeof dialog.page === 'function' ? dialog.page() : dialog
  return scope.getByRole('dialog', { name: title, exact: true }).or(scope.getByRole('alertdialog', { name: title, exact: true }))
}
/** Saved connections in the Connect dialog's history, by the text they show. */
export const savedConnections = (dialog, text) => dialog.locator(part.connectionChoice, { hasText: text })
/** A connection's environment tag (its pill) in a place: explorer, tab, query or status. */
export const environmentPill = (scope, place) => scope.locator(`${part.environmentTag}[data-place="${place}"] ${part.statusPill}`)

// Toasts

/** The toast stack (a region named Notifications) and its toasts, each a group named by its severity. */
export const toastStack = page => page.getByRole('region', { name: 'Notifications', exact: true })
/** The status bar's bell, by the name it has while there are notifications, and its count. */
export const notificationBell = page => statusBar(page).getByRole('button', { name: /^(?:Hide|Show) \d+ notifications?$/ })
/** The bell, also while there is nothing to show. */
export const statusBell = page => statusBar(page).getByRole('button', { name: /^(?:(?:Hide|Show) \d+ notifications?|No notifications)$/ })
export const notificationCount = page => notificationBell(page).locator(part.notificationCount)
export const toasts = page => toastStack(page).getByRole('group')
export const toastMessage = toast => toast.locator(part.toastMessage)
/** Waits for the toast saying `text`, then dismisses it, so the same words from the next action are a new toast. */
export async function seeToast(page, text, options) {
  const toast = toasts(page).filter({ hasText: text })
  await expect(toast).toBeVisible(options)
  await toast.getByRole('button', { name: 'Dismiss notification', exact: true }).click()
  await expect(toast).toHaveCount(0)
}
/** The header above a stack of more than one toast: how many there are (shown and waiting), and Clear all. */
export const toastStackCount = page => toastStack(page).locator(part.toastStackCount)
/** The line under the shown toasts saying how many more wait their turn ("1 more notification"), when any do. */
export const toastsWaiting = page => toastStack(page).locator(part.toastsWaiting)
export const clearAllToasts = page => toastStack(page).getByRole('button', { name: 'Clear All Notifications', exact: true })
/** Every place (`x,y`) an element is drawn at while `act` runs, frame by frame: one place when nothing pushed it. */
export async function placesDuring(locator, act) {
  await locator.evaluate(element => {
    const own = element.ownerDocument.defaultView, seen = own.__places = new Set()
    const look = () => { if (own.__places !== seen) return; const box = element.getBoundingClientRect(); seen.add(`${Math.round(box.x)},${Math.round(box.y)}`); own.requestAnimationFrame(look) }
    look()
  })
  await act()
  return locator.evaluate(element => { const own = element.ownerDocument.defaultView, seen = own.__places; own.__places = undefined; return [...seen] })
}
/** The live region that reads toasts politely (info and warning), or at once (errors) with `assertive`. */
export const toastAnnouncer = (page, assertive = false) => page.locator(`${part.toastLayer} > [role="${assertive ? 'alert' : 'status'}"]`)

// Document frames (src/renderer/src/kit/DocumentFrame.tsx): Activity Monitor, SSIS documents, properties as documents

/** A document's frame, a region named by its title. */
export const documentFrame = (page, title) => page.getByRole('region', named(title))
/** The header row, for its height (it has no role of its own inside the frame's region). */
export const documentHeader = frame => frame.locator(part.documentHeader)
export const documentCrumbs = frame => frame.getByRole('navigation', { name: 'Location', exact: true }).getByRole('listitem')
/** A crumb may be plain text, split in the middle, or wrapped onto a hidden line. Check both ends of the visible fragment. */
export const documentCrumbShows = (step, fragment) => step.evaluate((item, value) => {
  const walker = document.createTreeWalker(item.firstElementChild, NodeFilter.SHOW_TEXT)
  for (let text = walker.nextNode(); text; text = walker.nextNode()) {
    const start = text.data.indexOf(value)
    if (start < 0) continue
    const range = document.createRange()
    range.setStart(text, start)
    range.setEnd(text, start + value.length)
    const box = range.getBoundingClientRect()
    return box.width > 0 && [box.left + 1, box.right - 1].every(x => text.parentElement.contains(document.elementFromPoint(x, box.top + box.height / 2)))
  }
  return false
}, fragment)
/** The header's age of what it shows (a StaleBadge), beside its state pill (documentState). */
export const documentStaleBadge = frame => documentHeader(frame).locator(part.staleBadge)
/** The fact line's values, in order. */
export const documentFactValues = frame => frame.locator(part.documentFacts).locator('dd')
export const sectionList = frame => frame.getByRole('navigation', { name: 'Sections', exact: true })
/** The unified ObjectInspectorFrame's horizontal tab strip and one tab by title prefix (ignoring trailing counts/marks). */
export const inspectorTabs = frame => frame.getByRole('tablist', { name: 'Object sections', exact: true })
export const inspectorTab = (frame, name) => inspectorTabs(frame).getByRole('tab', { name: new RegExp(`^${escaped(name)}(?:\\s|\\(|$)`) })
export const inspectorTabLabels = frame => inspectorTabs(frame).getByRole('tab').locator(part.inspectorTabLabel)
export const inspectorPanel = frame => frame.getByRole('tabpanel')
/** The digit precedes the label in the DOM even when CSS puts it after the count. Measure the painted order. */
export async function expectPeekColumnsShortcut(card, count, accessibleName) {
  const tab = inspectorTab(card, 'Columns')
  await expect(tab).toHaveAccessibleName(accessibleName)
  await expect(tab).toHaveAttribute('title', process.platform === 'darwin' ? 'Columns · ⌘4' : 'Columns · Ctrl+4')
  await card.press('4')
  await expect(inspectorTab(card, 'Overview')).toHaveAttribute('aria-selected', 'true')
  await card.press('ControlOrMeta+4')
  await expect(tab).toHaveAttribute('aria-selected', 'true')
  const digit = tab.locator(part.inspectorTabDigit), label = tab.locator(part.inspectorTabLabel), number = tab.locator(part.inspectorTabNumber)
  await expect(digit).toHaveText('4')
  await expect(digit).toHaveCSS('opacity', '1')
  await expect(label).toHaveText('Columns')
  await expect(number).toHaveText(String(count))
  for (const item of [digit, label, number]) await expect(item).toBeInViewport({ ratio: 1 })
  const [key, name, total] = await Promise.all([digit, label, number].map(item => item.boundingBox()))
  expect(key.x + key.width).toBeLessThanOrEqual(name.x)
  expect(name.x + name.width).toBeLessThanOrEqual(total.x)
  // Measure the placeholder, a three-digit count and a truncated list without changing the fixture's data.
  const widths = await number.evaluate(element => {
    const text = element.firstChild, tab = element.closest('[role="tab"]'), saved = text.nodeValue
    try {
      return ['', '100', '1,024+', saved].map(value => {
        text.nodeValue = value
        return tab.getBoundingClientRect().width
      })
    } finally {
      text.nodeValue = saved
    }
  })
  expect(new Set(widths).size).toBe(1)
}
/** Measures balanced 3-column step card geometry (44px type badge + aligned ✓ and ✗ columns) in Chromium. */
export const stepCardFlowGeometry = listbox => listbox.getByRole('option').evaluateAll((cards, selectors) => cards.map(card => {
  const type = card.querySelector(selectors.type)?.getBoundingClientRect()
  const ok = card.querySelector(selectors.ok)?.getBoundingClientRect()
  const bad = card.querySelector(selectors.bad)?.getBoundingClientRect()
  return {
    typeText: card.querySelector(selectors.type)?.textContent?.trim() ?? '',
    typeWidth: Math.round(type?.width ?? 0),
    okX: Math.round(ok?.x ?? -1),
    badX: Math.round(bad?.x ?? -1),
    okHeight: Math.round(ok?.height ?? 0),
    badHeight: Math.round(bad?.height ?? 0)
  }
}), { type: part.stepFlowType, ok: part.stepFlowOk, bad: part.stepFlowBad })
/** A section's item in the list by the section's id (its name says when the section needs attention). */
export const sectionItem = (frame, id) => sectionList(frame).locator(`[data-section="${id}"]`)
export const currentSectionItem = frame => sectionList(frame).locator('[aria-current="location"]')
/** The one item the list's tab stop is on. */
export const sectionTabStop = frame => sectionList(frame).locator('[tabindex="0"]')
/** The scrolling column of sections, a tab stop named after the document. */
export const sectionColumn = (frame, title) => frame.getByRole('region', named(title + ' sections'))
/** A section in the column, a group named by its heading (not a landmark). */
export const frameSection = (frame, title) => frame.getByRole('group', named(title))
/** A collapsible section's heading button. */
export const sectionToggle = section => section.getByRole('heading', { level: 2 }).getByRole('button')
export const scriptDrawer = frame => frame.getByRole('region', { name: 'Script', exact: true })
export const scriptToggle = frame => scriptDrawer(frame).getByRole('button', { name: 'Script', exact: true })
export const scriptSplitter = frame => frame.getByRole('separator', { name: 'Resize Script', exact: true })
/** The drawer's ways out (Open in Query Window, Save Script As…, Copy), by name, or all of them. */
export const scriptActions = (frame, name) => scriptDrawer(frame).getByRole('group', { name: 'Script', exact: true }).getByRole('button', name === undefined ? {} : named(name))
export const scriptNotice = frame => scriptDrawer(frame).getByRole('status')
export const scriptText = frame => scriptDrawer(frame).getByRole('textbox', { name: 'Script Text', exact: true })
/** Muted words after the title ("Database Properties"). */
export const documentSubtitle = frame => documentHeader(frame).locator(part.documentSubtitle)
/** The header's state pill ("Normal", "Restoring, Standby", Loading, Not found). */
export const documentState = frame => documentHeader(frame).locator(part.statusPill)
/** What the document says between its header and content: its last action's outcome, a failure with its actions, or a note. */
export const documentBanner = frame => frame.locator(part.documentBanner)
/** A verb in the header, whose group is named "<title> actions". */
export const documentVerb = (frame, title, name) => frame.getByRole('group', named(title + ' actions')).getByRole('button', named(name))
/** A property sheet's row (label, control, notes), by its control's label. */
export const propertyRow = (frame, label) => frame.locator(part.propertyField).filter({ has: frame.page().getByLabel(label, { exact: true }) })
const exactly = text => new RegExp(`^${text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`)
/** A read-only fact's value, by its label. */
export const propertyFact = (frame, label) => frame.locator(part.propertyFact).filter({ has: frame.page().getByRole('term').filter({ hasText: exactly(label) }) }).getByRole('definition')
/** The strip under a property sheet's sections that shows the hovered or focused row's whole description. */
export const fieldHint = frame => frame.locator(part.fieldHint)
/** A live document's label of what its view is doing, in its header (kit/LivePill.tsx). */
export const livePill = scope => scope.locator(part.livePill)
/** A document's title, its one level 1 heading. */
export const documentTitle = frame => frame.getByRole('heading', { level: 1 })
/** What the document is doing now ("Saving the job…"), in the room its header has left over, or the state's while that is awaited. */
export const documentProgress = frame => documentHeader(frame).locator(part.documentProgress)
/** What is wrong with where a header's parts are: a path cut while the progress has room, a chevron without its step's words, a part cut before the one that
 *  gives way ahead of it has gone, a title that is cut, or a part of the heading that runs past it towards the buttons. Empty when all fit. */
export const documentHeadingProblems = frame => documentTitle(frame).evaluate((title, { progress, stateRoom, pill, pillLabel, subtitle }) => {
  const heading = title.parentElement, end = heading.getBoundingClientRect().right, room = heading.querySelector(`:scope > ${progress}`)?.getBoundingClientRect().width ?? 0
  const cut = [...heading.querySelectorAll('nav li > :first-child')].filter(crumb => crumb.scrollWidth > crumb.clientWidth).map(crumb => crumb.textContent)
  // What shows of a box inside the path, which hides the steps it has no room for.
  const shown = item => {
    const box = item.getBoundingClientRect(), path = item.closest('nav').getBoundingClientRect()
    return box.top < path.bottom - 1 && box.bottom > path.top + 1 ? Math.max(0, Math.min(box.right, path.right) - Math.max(box.left, path.left)) : 0
  }
  const bare = [...heading.querySelectorAll('nav li')].filter(step => {
    const words = shown(step.firstElementChild), chevron = shown(step.lastElementChild), whole = step.lastElementChild.getBoundingClientRect().width
    return words + chevron > 0 && (words < Math.min(16, step.firstElementChild.scrollWidth) - 1 || chevron < whole - 1)
  }).map(step => step.textContent)
  // Exact widths: a hundredth of a pixel too few already ends the text in an ellipsis, which the whole pixels of clientWidth do not show.
  const isCut = item => {
    const text = document.createRange()
    text.selectNodeContents(item)
    return text.getBoundingClientRect().width > item.getBoundingClientRect().width + 0.005
  }
  const words = [...heading.querySelectorAll(`:scope > ${pill}, :scope > ${stateRoom} > ${pill}`)].flatMap(item => [...item.querySelectorAll(pillLabel)]), widthOf = item => item?.getBoundingClientRect().width ?? 0
  const about = widthOf(heading.querySelector(subtitle))
  // The room of a document without a state of its own, while nothing stands in it.
  const spare = widthOf([...heading.querySelectorAll(`:scope > ${stateRoom}:not([data-room])`)].find(item => !item.textContent))
  const early = [...words.filter(label => isCut(label) && about > 1).map(label => `the state "${label.textContent}" is cut beside ${about.toFixed(1)} px of the words after the title`),
    ...isCut(title) ? words.filter(label => widthOf(label) > 1).map(label => `the title is cut beside ${widthOf(label).toFixed(1)} px of the state "${label.textContent}"`) : [],
    ...isCut(title) && spare > 1 ? [`the title is cut beside ${spare.toFixed(1)} px of empty room`] : []]
  return [...early, ...bare.length ? [`the path shows a chevron without its words (${bare.join(', ')})`] : [], ...cut.length && room > 1 ? [`the path is cut (${cut.join(', ')}) beside ${Math.round(room)} px kept for progress`] : [],
    ...title.scrollWidth > title.clientWidth ? [`the title is cut to ${title.clientWidth} of ${title.scrollWidth} px`] : [],
    ...[...heading.children].filter(item => item.getBoundingClientRect().right > end + 0.5).map(item => `${item.textContent} ends ${Math.round(item.getBoundingClientRect().right - end)} px past the heading`)]
}, { progress: part.documentProgress, stateRoom: part.documentStateRoom, pill: part.statusPill, pillLabel: part.statusPillLabel, subtitle: part.documentSubtitle })
/** The header's controls and verbs, a group named after the document's title. */
export const documentActions = (frame, title) => frame.getByRole('group', named(title + ' actions'))
export const documentContent = frame => frame.locator(part.documentContent)
/** Scrolling SSIS operations/execution page inside a document frame. */
export const ssisPage = frame => frame.locator(part.ssisPage)
export const tileCaptions = frame => frame.locator(part.tileCaption)
export const tileValues = frame => frame.locator(part.tileValue)
export const tileCharts = frame => frame.locator(part.tileChart)
/** TempDB & Memory pane toolbar, grids, and manual Buffer Pool state surface. */
export const tempdbMemoryTools = frame => frame.getByRole('toolbar', { name: 'TempDB and Memory views', exact: true })
export const tempdbFilesGrid = frame => frame.getByRole('grid', { name: /^TempDB Files/ })
export const tempdbSessionsGrid = frame => frame.getByRole('grid', { name: /^TempDB Sessions/ })
export const memoryClerksGrid = frame => frame.getByRole('grid', { name: /^Memory Clerks/ })
export const bufferPoolGrid = frame => frame.getByRole('grid', { name: /^Buffer Pool by Database/ })
export const bufferPoolSurface = frame => frame.locator('[data-activity-buffer-pool]')

// Menus and the quick input

export const openMenus = page => page.getByRole('menu')
/** The item the keyboard or pointer has made current in an open menu. */
export const activeMenuItem = page => openMenus(page).locator('[role^="menuitem"][data-active]')
/** A menu's items by the names screen readers read: their labels, without the drawn keys and chevrons. */
export const menuItemNames = (menu, { disabled } = {}) => menu.locator(`[role^="menuitem"]${disabled ? '[aria-disabled="true"]' : ''}`)
  .evaluateAll(items => items.map(item => [...item.children].filter(child => child.getAttribute('aria-hidden') !== 'true').map(child => child.textContent).join('')))
/** The command palette and the pickers that share its widget (a dialog named by its title or its input). */
export const aboutDialog = page => page.getByRole('dialog', { name: 'About Varia', exact: true })
export const releaseNotesPage = page => page.getByRole('region', { name: 'Release Notes', exact: true })
export const helpPage = (page, title = 'Getting Started') => page.getByRole('region', { name: title, exact: true })
export const quickInput = page => page.locator(part.quickInput)
export const quickInputBox = page => quickInput(page).getByRole('combobox')
export const quickInputRows = page => quickInput(page).getByRole('option')
/** The row the input's active descendant names. */
export const quickInputActive = page => quickInput(page).getByRole('option', { selected: true })
/** The live region for a hint or an error under the rows; it stays in place while empty. */
export const quickInputMessage = page => quickInput(page).locator('[aria-live="polite"]')

// Live charts (src/renderer/src/live/LiveChart.tsx), inside the box a suite mounted one in.
export const chartTooltip = box => box.locator(part.chartTooltip)
/** The legend, named after the chart's title: shown only for two or more series. */
export const chartLegend = box => box.getByRole('list', { name: / series$/ })
export const chartSwatchLines = box => box.locator(part.chartSwatch).locator('line')
/** View as table's grid (LocalGrid, card), named after the chart's title ("Synthetic metrics table, 12 rows, 2 columns"). */
export const chartTable = box => box.getByRole('grid', { name: / table(?:, |$)/ })
/** Query Store's plan area, under the plan's toolbar. */
export const queryStorePlanArea = scope => scope.locator('.qs-plan-viewer-wrap')
/** The line above it: how many of the window's samples it lists. */
export const chartTableCaption = box => box.locator(part.chartTableCaption)

// Multi-Server & Cross-Engine query surfaces
export const explorerMultiBar = page => page.getByRole('region', { name: 'Multi-server selection', exact: true })
export const multiTargetTrigger = scope => queryBar(scope).getByRole('group', { name: 'Targets', exact: true }).getByRole('button')
export const multiTargetPopover = page => page.getByRole('dialog', { name: /^(?:Query|Cross-Engine) Targets$/ })
/** The Run Mode prompt: over its query's editor, named "<query>: Execute across …", or a modal over the main window. */
export const multiExecuteDialog = page => page.getByRole('dialog', { name: /^(?:.+: )?Execute across / })
export const multiRunSummary = page => outputPane(page).getByRole('region', { name: 'Multi-server execution summary', exact: true })
export const messagesFilterBar = page => outputPane(page).getByRole('region', { name: 'Filter Messages by Server', exact: true })
export const crossEngineBar = page => page.getByRole('toolbar', { name: 'Cross-Engine editor layout', exact: true })
export const crossEnginePane = (page, dialect) => page.locator(`${part.crossEnginePane}[data-cross-dialect="${dialect}"]`)
/** A pane's target chips as drawn: whether each server name is cut, and the width of its database (0 when left out). */
export const crossEngineChips = pane => pane.locator(part.crossEngineChip).evaluateAll((chips, [name, database]) => chips.map(chip => {
  const server = chip.querySelector(name), shown = chip.querySelector(database), hidden = chip.hasAttribute('data-hide-db')
  return { name: server.textContent, cut: server.scrollWidth > server.clientWidth, database: hidden ? 0 : shown.clientWidth, databaseCut: !hidden && shown.scrollWidth > shown.clientWidth }
}), [part.crossEngineChipName, part.crossEngineChipDatabase])
export const crossEngineGuardStrip = scope => scope.locator(part.crossEngineGuardStrip)

// Job Activity Monitor (AP-3): slim KPI tiles, single grouped toolbar, and portal action menus.
export const jamTile = (frame, name) => frame.getByRole('group', { name: 'Job counts', exact: true }).getByRole('button', { name: new RegExp(`^${escaped(name)}: `) })
export const jamToolbar = frame => frame.getByRole('toolbar', { name: 'Job actions', exact: true })
export const jamMenu = (page, name) => page.getByRole('menu', named(name))
export async function chooseJamEnableAction(page, frame, name) {
  const trigger = jamToolbar(frame).getByRole('button', { name: 'Enable / Disable', exact: true })
  if (await trigger.getAttribute('aria-expanded') !== 'true') await trigger.click()
  await jamMenu(page, 'Enable / Disable').getByRole('menuitem', named(name)).click()
}
export async function chooseJamMoreAction(page, frame, name) {
  const trigger = jamToolbar(frame).getByRole('button', { name: 'More Actions', exact: true })
  if (await trigger.getAttribute('aria-expanded') !== 'true') await trigger.click()
  await jamMenu(page, 'More Actions').getByRole('menuitem', named(name)).click()
}
/** Asks for Suspend Jobs…, which a narrow toolbar (a 1024x768 display) keeps in More actions. */
export async function chooseJamSuspend(page, frame) {
  const verb = jamToolbar(frame).getByRole('button', { name: 'Suspend Jobs…', exact: true })
  if (await verb.count()) await verb.click()
  else await chooseJamMoreAction(page, frame, 'Suspend Jobs…')
}
/** Picks a log in the Log File Viewer's Recycle menu. */
export async function chooseRecycle(page, frame, name) {
  await documentHeader(frame).getByRole('button', { name: 'Recycle', exact: true }).click()
  await page.getByRole('menu', named('Recycle')).getByRole('menuitem', named(name)).click()
}
export const jamSuspendChip = (frame, count) => jamToolbar(frame).getByRole('button', { name: `Suspended (${count}) maintenance snapshots`, exact: true })
export const jamSuspendDialog = page => page.getByRole('dialog', { name: 'Suspend Jobs for Maintenance', exact: true })
export const jamSuspendPopover = page => page.getByRole('dialog', { name: 'Maintenance suspend snapshot', exact: true })
export const fleetToolbar = frame => frame.getByRole('toolbar', { name: 'Fleet job actions', exact: true })
/** What is wrong with where a job toolbar's parts are: one cut off by the toolbar's edge, or two drawn over each other. Empty when all fit. */
export const toolbarOverlaps = toolbar => toolbar.evaluate(element => {
  const end = element.lastElementChild, bar = element.getBoundingClientRect(), problems = []
  const parts = [...[...element.children].filter(item => item !== end), ...end.children]
    .map(item => ({ name: item.getAttribute('aria-label') ?? (item.textContent || item.className), box: item.getBoundingClientRect() }))
    .filter(({ box }) => box.width > 1) // not the hidden text for screen readers
  const edges = box => `${Math.round(box.left)}-${Math.round(box.right)}`
  for (const [index, { name, box }] of parts.entries()) {
    if (box.left < bar.left - 0.5 || box.right > bar.right + 0.5) problems.push(`${name} (${edges(box)}) leaves the toolbar (${edges(bar)})`)
    for (const other of parts.slice(index + 1)) {
      if (Math.min(box.right, other.box.right) - Math.max(box.left, other.box.left) > 0.5 && Math.min(box.bottom, other.box.bottom) - Math.max(box.top, other.box.top) > 0.5) problems.push(`${name} (${edges(box)}) is over ${other.name} (${edges(other.box)})`)
    }
  }
  return problems
})
export const fleetServerChips = frame => frame.getByRole('group', { name: 'Filter by server', exact: true })

/** Where a PropertyField control's focus ring ends (its outline drawn outside it, if any) and where the field's note starts, in px from the top. */
export const fieldRingAndNote = control => control.evaluate(element => {
  const style = getComputedStyle(element), note = element.closest('.property-field')?.querySelector('.property-field-note')
  return { ringBottom: element.getBoundingClientRect().bottom + Math.max(0, parseFloat(style.outlineOffset) + parseFloat(style.outlineWidth)), noteTop: note?.getBoundingClientRect().top ?? Infinity }
})

// Editor Tab Emphasis Studio (Options) and SQL editor tab groups.
export const tabStudio = scope => scope.getByRole('region', { name: 'Editor Tab Emphasis Studio', exact: true })
export const tabStyleCards = scope => tabStudio(scope).getByRole('radiogroup', { name: 'Active Tab Emphasis Style', exact: true }).getByRole('radio')
export const tabStyleCard = (scope, styleId) => tabStyleCards(scope).and(scope.locator(`[data-value="${styleId}"]`))
export const tabStudioGroups = scope => scope.locator(part.tabStudioGroups)
export const tabStudioTabIcon = scope => scope.locator(part.tabStudioTabIcon)
export const tabStudioTabEnvironment = scope => scope.locator(part.tabStudioTabEnvironment)
export const sqlEditorGroups = page => page.locator(part.sqlEditorGroups)

// Object / Schema Diff document (QOL-14).
export const objectDiffDocument = page => page.locator('[data-object-diff]')
export const objectDiffToolbar = page => page.getByRole('toolbar', { name: 'Object diff actions', exact: true })
export const objectDiffSide = (page, side) => objectDiffDocument(page).locator(`[data-diff-side="${side}"]`)
export const objectDiffEditor = page => objectDiffDocument(page).locator('.monaco-diff-editor')

// Deadlock Graph Viewer (QOL-17).
export const deadlockToolbar = page => page.getByRole('toolbar', { name: 'Deadlock graph controls', exact: true })
export const deadlockNodes = page => page.getByRole('listbox', { name: 'Deadlock graph nodes', exact: true })
export const deadlockInspector = page => page.getByRole('complementary', { name: 'Deadlock inspector', exact: true })
export const deadlockEvents = page => page.getByRole('listbox', { name: 'Deadlock events', exact: true })

/** Workbench and SSIS actions share the same spacing and control height. A discard question changes the colors. */
export async function expectDialogFooter(dialog, { confirming = false } = {}) {
  const footer = dialog.locator('.dialog-footer').filter({ visible: true })
  await expect(footer).toHaveCount(1)
  const layout = await footer.evaluate((bar, warning) => {
    const style = getComputedStyle(bar)
    const pixels = name => parseFloat(style.getPropertyValue(name))
    const gap = pixels('--varia-space-2'), inset = pixels('--varia-space-4')
    let colors = style.backgroundColor === 'rgba(0, 0, 0, 0)'
    if (warning) {
      const sample = bar.appendChild(document.createElement('span'))
      sample.hidden = true
      sample.style.backgroundColor = 'var(--varia-statusPill-warningBackground)'
      sample.style.color = 'var(--varia-statusPill-warningForeground)'
      const expected = getComputedStyle(sample)
      colors = style.backgroundColor === expected.backgroundColor && style.color === expected.color
      sample.remove()
    }
    return {
      height: bar.offsetHeight, colors,
      spacing: parseFloat(style.columnGap) === gap && parseFloat(style.paddingTop) === gap && parseFloat(style.paddingBottom) === gap
        && parseFloat(style.paddingLeft) === inset && parseFloat(style.paddingRight) === inset,
      actions: [...bar.querySelectorAll('button')].map(button => button.offsetHeight === pixels('--varia-control'))
    }
  }, confirming)
  expect(layout).toMatchObject({ colors: true, spacing: true })
  expect(layout.actions.length).toBeGreaterThan(0)
  expect(layout.actions).not.toContain(false)
  return layout.height
}

/** Inline dialogs share the Options title height and action density at either workbench density. */
export async function expectDialogSpacing(dialog) {
  const layout = await dialog.evaluate(root => {
    const pixels = name => parseFloat(getComputedStyle(root).getPropertyValue(name))
    const heading = root.querySelector('.connection-heading')
    const close = heading.querySelector('button')
    return {
      heading: heading.offsetHeight === pixels('--varia-header'),
      close: close.offsetWidth === pixels('--varia-control') && close.offsetHeight === close.offsetWidth
    }
  })
  expect(layout).toEqual({ heading: true, close: true })
  await expectDialogFooter(dialog)
}
