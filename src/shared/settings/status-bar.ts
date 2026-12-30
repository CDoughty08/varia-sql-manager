import { defaultInactiveTabOpacity, defaultIndicatorThicknessPx } from '../theme/tab-emphasis'
import type { SettingDef } from './types'

/**
 * Text Editor › Editor Tab and Status Bar: SSMS 22's settings, in its categories and its alphabetical order, with
 * its wording. SSMS's status bar colours, Include selected row and column, and Tab Text are not here yet. The server, login
 * and database settings apply wherever the query's facts show: the window's status bar, or the query window status bar when
 * it is on. Execution time and row count belong to the query window status bar: without it the results head shows them.
 */
export const statusBarSettings = [
  {
    key: 'textEditor.statusBar.executionTime', page: 'textEditor.editorTabAndStatusBar', group: 'Status Bar Content', label: 'Display execution time', type: 'enum', default: 'elapsed', enabledBy: 'textEditor.statusBar.queryWindow',
    values: [{ value: 'elapsed', label: 'Elapsed' }, { value: 'end', label: 'End' }, { value: 'none', label: 'None' }], keywords: ['elapsed', 'time', 'duration', 'end time'],
    description: 'Select type of time display to include on the query window status bar: how long the query has run or ran (Elapsed), or the time its last execution ended (End). Without that bar the results head shows how long the query ran and when it ended.'
  },
  {
    key: 'textEditor.statusBar.showDatabase', page: 'textEditor.editorTabAndStatusBar', group: 'Status Bar Content', label: 'Include database name', type: 'boolean', default: true,
    description: 'Include the database name on the status bar.'
  },
  {
    key: 'textEditor.statusBar.showLogin', page: 'textEditor.editorTabAndStatusBar', group: 'Status Bar Content', label: 'Include login name', type: 'boolean', default: true, keywords: ['spid', 'session'],
    description: 'Include the connection\'s login on the status bar, with the session id, `login (SPID)`, once the query has run.'
  },
  {
    key: 'textEditor.statusBar.showRowCount', page: 'textEditor.editorTabAndStatusBar', group: 'Status Bar Content', label: 'Include row count', type: 'boolean', default: true, keywords: ['rows'], enabledBy: 'textEditor.statusBar.queryWindow',
    description: 'Include count of returned rows on the query window status bar. Without that bar the results head shows the rows.'
  },
  {
    key: 'textEditor.statusBar.showServer', page: 'textEditor.editorTabAndStatusBar', group: 'Status Bar Content', label: 'Include server name', type: 'boolean', default: true, keywords: ['version'],
    description: 'Include server name on the status bar, with the server\'s major and minor version.'
  },
  {
    key: 'textEditor.statusBar.queryWindow', page: 'textEditor.editorTabAndStatusBar', group: 'Status Bar Layout and Colors', label: 'Show query window status bar', type: 'boolean', default: false,
    keywords: ['classic', 'legacy', 'query status bar', 'spid'],
    description: 'Shows the state, server, login, database, time and row count of the query you see in the main window, around its editor area. The bar stays, empty, beside other pages such as Activity Monitor. When off, the window status bar shows connection details and the output toolbar shows the run summary. Separate query windows keep their own footer.'
  },
  {
    key: 'textEditor.statusBar.location', page: 'textEditor.editorTabAndStatusBar', group: 'Status Bar Layout and Colors', label: 'Status bar location', type: 'enum', default: 'bottom', enabledBy: 'textEditor.statusBar.queryWindow',
    values: [{ value: 'bottom', label: 'Bottom' }, { value: 'top', label: 'Top' }], keywords: ['position', 'top', 'bottom'],
    description: 'Place the status bar above the main editor area or below it, including any visible output.'
  },
  {
    key: 'textEditor.editorTab.activeTabEmphasis', page: 'textEditor.editorTabAndStatusBar', group: 'Editor Tab Emphasis', label: 'Active tab emphasis', type: 'enum', default: 'abCombined',
    values: [
      { value: 'abCombined', label: 'Bottom Bar + Accent Wash' },
      { value: 'bottomBar', label: 'Bottom Bar' },
      { value: 'accentWash', label: 'Accent Wash + Frame' },
      { value: 'floatingPill', label: 'Floating Pill' },
      { value: 'leftBar', label: 'Left Accent Bar' },
      { value: 'contrastSplit', label: 'Top Focus / Bottom Connection' },
      { value: 'baseline', label: 'Classic Bold Only' }
    ],
    keywords: ['tab', 'active', 'emphasis', 'highlight', 'pill', 'wash', 'bar'],
    description: 'Visual emphasis applied to the active tab in each editor group.'
  },
  {
    key: 'textEditor.editorTab.indicatorColorMode', page: 'textEditor.editorTabAndStatusBar', group: 'Editor Tab Emphasis', label: 'Focus indicator color', type: 'enum', default: 'themeAccent',
    values: [
      { value: 'themeAccent', label: 'Theme Accent' },
      { value: 'connectionColor', label: 'Connection Color' },
      { value: 'custom', label: 'Custom' }
    ],
    keywords: ['tab', 'indicator', 'accent', 'connection color', 'custom'],
    description: 'Color used for the active tab focus indicator, wash, and frame.'
  },
  {
    key: 'textEditor.editorTab.indicatorCustomColor', page: 'textEditor.editorTabAndStatusBar', group: 'Editor Tab Emphasis', label: 'Custom indicator color', type: 'text',
    default: '#5da9e9', maxLength: 7, pattern: '#[0-9a-fA-F]{6}', patternHint: 'must be a #rrggbb hex color such as #5da9e9', placeholder: '#5da9e9',
    keywords: ['tab', 'custom color', 'hex', 'swatch'],
    description: 'Hex color (#rrggbb) used for the active tab indicator when Focus indicator color is set to Custom.'
  },
  {
    key: 'textEditor.editorTab.indicatorThicknessPx', page: 'textEditor.editorTabAndStatusBar', group: 'Editor Tab Emphasis', label: 'Indicator thickness', type: 'enum', default: defaultIndicatorThicknessPx,
    values: [
      { value: '1.5', label: '1.5 px' },
      { value: '2', label: '2 px' },
      { value: '2.5', label: '2.5 px' },
      { value: '3', label: '3 px' },
      { value: '3.5', label: '3.5 px' },
      { value: '4', label: '4 px' }
    ],
    keywords: ['tab', 'thickness', 'bar', 'px'],
    description: 'Thickness in pixels of the active tab focus indicator bar.'
  },
  {
    key: 'textEditor.editorTab.activeWashOpacity', page: 'textEditor.editorTabAndStatusBar', group: 'Editor Tab Emphasis', label: 'Active tab wash opacity', type: 'integer',
    min: 0, max: 30, default: 13, unit: '%', hint: 'max 30% for contrast',
    keywords: ['tab', 'wash', 'tint', 'opacity', 'contrast'],
    description: 'Tint opacity blended onto the active tab background, capped at 30% to preserve text contrast.'
  },
  {
    key: 'textEditor.editorTab.activeFrameOpacity', page: 'textEditor.editorTabAndStatusBar', group: 'Editor Tab Emphasis', label: 'Active frame opacity', type: 'integer',
    min: 0, max: 80, default: 36, unit: '%',
    keywords: ['tab', 'frame', 'hairline', 'outline', 'opacity'],
    description: 'Opacity of the active tab side hairlines or floating pill outline ring.'
  },
  {
    key: 'textEditor.editorTab.inactiveTabOpacity', page: 'textEditor.editorTabAndStatusBar', group: 'Editor Tab Emphasis', label: 'Inactive tab opacity', type: 'integer',
    min: 45, max: 100, default: defaultInactiveTabOpacity, unit: '%',
    keywords: ['tab', 'inactive', 'dim', 'opacity'],
    description: 'Opacity of inactive editor tabs relative to the active tab.'
  },
  {
    key: 'textEditor.editorTab.inactiveConnectionStripeOpacity', page: 'textEditor.editorTabAndStatusBar', group: 'Editor Tab Emphasis', label: 'Inactive connection stripe opacity', type: 'integer',
    min: 0, max: 100, default: 32, unit: '%',
    keywords: ['tab', 'connection', 'stripe', 'inactive', 'opacity'],
    description: 'Opacity of the connection color stripe on inactive tabs.'
  },
  {
    key: 'textEditor.editorTab.unfocusedSplitEmphasis', page: 'textEditor.editorTabAndStatusBar', group: 'Editor Tab Icons and Split Groups', label: 'Unfocused split group emphasis', type: 'enum', default: 'muted',
    values: [
      { value: 'muted', label: 'Muted' },
      { value: 'minimal', label: 'Minimal' },
      { value: 'matchActive', label: 'Match Active' }
    ],
    keywords: ['split', 'group', 'unfocused', 'tab', 'emphasis'],
    description: 'How the active tab in an unfocused split editor group is emphasized relative to the focused group.'
  },
  {
    key: 'textEditor.editorTab.showDialectIcons', page: 'textEditor.editorTabAndStatusBar', group: 'Editor Tab Icons and Split Groups', label: 'Show dialect icons on query tabs', type: 'boolean', default: true,
    keywords: ['tab', 'icon', 'dialect', 'tsql', 'bigquery', 'cross-engine'],
    description: 'Show distinct SQL Server, BigQuery, and Cross-Engine dialect icons on query tabs.'
  },
  {
    key: 'textEditor.editorTab.dialectIconColoring', page: 'textEditor.editorTabAndStatusBar', group: 'Editor Tab Icons and Split Groups', label: 'Dialect icon coloring', type: 'enum', default: 'dialectTinted',
    values: [
      { value: 'dialectTinted', label: 'Dialect-tinted' },
      { value: 'monochrome', label: 'Monochrome' }
    ],
    keywords: ['tab', 'icon', 'color', 'monochrome', 'dialect'],
    description: 'Tint query tab dialect icons by SQL engine or render them in monochrome.'
  }
] as const satisfies readonly SettingDef[]
