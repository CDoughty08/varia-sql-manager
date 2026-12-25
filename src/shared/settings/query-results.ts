import type { SettingDef } from './types'

/** Query Results pages. */
export const queryResultsSettings = [
  {
    key: 'queryResults.grid.layout', page: 'queryResults.sqlServer.grid', group: 'Grid display', label: 'Show results', type: 'enum',
    values: [{ value: 'stacked', label: 'Stacked' }, { value: 'tabs', label: 'As tabs' }], default: 'tabs',
    keywords: ['layout', 'tabs', 'stacked', 'stack', 'groups', 'results', 'pivot', 'comparison', 'view'],
    description: 'Stacked shows every result of a run one under another, each Pivot under its result, comparisons last. The As tabs layout shows one grid at a time, with a tab for each result and comparison and the selected result\'s Table and Pivot beneath. When the tabs do not fit, Go to Result… lists every result, view and comparison. Each grid keeps its scroll, column widths, selection, sort and filters. Each query tab follows this default until you switch layouts in that tab.'
  },
  {
    key: 'queryResults.grid.sortText', page: 'queryResults.sqlServer.grid', group: 'Grid display', label: 'Sort text columns by', type: 'enum',
    values: [{ value: 'value', label: 'Value' }, { value: 'chars', label: 'Length in characters' }, { value: 'bytes', label: 'Length in bytes' }], default: 'value',
    keywords: ['sort', 'order', 'length', 'len', 'datalength', 'characters', 'bytes', 'text'],
    description: 'Value sorts text by the column\'s collation, with NULL first ascending. Length in characters counts spaces too. Length in bytes sorts text and binary columns by DATALENGTH. Other columns always sort by value. Each query tab follows this default until you change Sort Text By in that tab. The change re-sorts affected in-memory grids in that tab and leaves windowed BigQuery results alone.'
  },
  {
    key: 'queryResults.grid.whitespace', page: 'queryResults.sqlServer.grid', group: 'Grid display', label: 'Show white space in results', type: 'enum',
    values: [{ value: 'none', label: 'Off' }, { value: 'spaces', label: 'Spaces and tabs' }, { value: 'all', label: 'All white space' }], default: 'none',
    keywords: ['whitespace', 'white space', 'spaces', 'tabs', 'line breaks', 'crlf', 'nbsp', 'invisible'],
    description: 'Spaces show as a raised dot (·) and tabs as an arrow (→). All white space also names line breaks (CR, LF, CRLF) and invisible characters such as no-break and zero-width spaces, BOM and other Unicode spaces. Copy and Save Results As keep the original values. Each query tab follows this default until you change White space in that tab. Other grids, including live grids, share this setting.'
  },
  {
    key: 'queryResults.grid.showColumnTypes', page: 'queryResults.sqlServer.grid', group: 'Grid display', label: 'Show column data types in the column headers', type: 'boolean', default: true,
    keywords: ['type', 'data type', 'header', 'int', 'nvarchar'],
    description: 'Each column header shows the column\'s SQL type after its name, in smaller text: int, nvarchar(50), decimal(18,2). The header\'s tooltip names the type either way. Column widths already set are kept when this changes.'
  },
  {
    key: 'queryResults.grid.rowSize', page: 'queryResults.sqlServer.grid', group: 'Grid display', label: 'Show row size behind row numbers', type: 'boolean', default: true,
    keywords: ['row size', 'bytes', 'datalength', 'bar', 'gutter', 'row number'],
    description: 'A bar behind each row number shows the row\'s size, the sum of DATALENGTH over its columns, scaled to the largest row of the result (or of its filtered rows). Large outliers (over half the largest and at least 4 KiB or 2.5× the mean) stand out. Hover a row number for the exact bytes. Each query tab follows this default until you toggle Row Size in that tab.'
  },
  {
    key: 'queryResults.grid.cellPreview', page: 'queryResults.sqlServer.grid', group: 'Grid display', label: 'Show the cell preview panel', type: 'boolean', default: false,
    keywords: ['preview', 'cell', 'inspector', 'json', 'xml', 'struct', 'array', 'string', 'monaco', 'multiline'],
    description: 'A panel beside the results shows the active cell\'s full contents (strings, JSON, XML, BigQuery structs and arrays) in a read-only Monaco editor. Each query tab follows this default until you open or close Cell Preview in that tab. Clicking a JSON, XML, struct or array cell or double-clicking any cell opens it there.'
  },
  {
    key: 'queryResults.grid.cellPreviewPosition', page: 'queryResults.sqlServer.grid', group: 'Grid display', label: 'Cell preview position', type: 'enum',
    values: [{ value: 'right', label: 'Right' }, { value: 'left', label: 'Left' }], default: 'right',
    keywords: ['preview', 'cell', 'side', 'left', 'right', 'dock', 'position', 'move'],
    description: 'Which side of the results the cell preview panel docks on. When Cell Preview and Column Profile share a side, Column Profile stays closest to the grid. The Move button in the panel\'s head, its right-click menu, More results tools (Cell Preview: Dock on Left) and the command palette change this too.'
  },
  {
    key: 'queryResults.grid.cellPreviewWidth', page: 'queryResults.sqlServer.grid', group: 'Grid display', label: 'Cell preview width', type: 'integer', min: 220, max: 900, default: 380, unit: 'px',
    keywords: ['preview', 'cell', 'width', 'size', 'resize', 'sash', 'splitter'],
    description: 'Default width of Cell Preview on either side. Drag the edge facing the grid to resize the panel in one query tab. Double-click that edge to follow this setting again. The panel takes at most 60 % of the room left beside Column Profile and Pivot so the grid keeps room.'
  },
  {
    key: 'queryResults.grid.columnProfile', page: 'queryResults.sqlServer.grid', group: 'Grid display', label: 'Show the column profile panel', type: 'boolean', default: false,
    keywords: ['profile', 'stats', 'statistics', 'distinct', 'nulls', 'min', 'max', 'histogram', 'length'],
    description: 'For each column of the last focused result set, the panel shows NULLs, distinct values (by the column\'s collation), lowest and highest values, lengths in characters and bytes, and a histogram. The SQL backend computes these figures for the rows the grid shows, sorted or filtered. Each query tab follows this default until you open or close Column Profile in that tab.'
  },
  {
    key: 'queryResults.grid.columnProfilePosition', page: 'queryResults.sqlServer.grid', group: 'Grid display', label: 'Column profile position', type: 'enum',
    values: [{ value: 'right', label: 'Right' }, { value: 'left', label: 'Left' }], default: 'right',
    keywords: ['profile', 'side', 'left', 'right', 'dock', 'position', 'move'],
    description: 'Which side of the results the column profile panel docks on. The Move button in the panel\'s head, its right-click menu, the results toolbar\'s More results tools menu (Column Profile: Dock on Left) and the command palette change this too. Pivot stays on the right.'
  },
  {
    key: 'queryResults.grid.columnProfileWidth', page: 'queryResults.sqlServer.grid', group: 'Grid display', label: 'Column profile width', type: 'integer', min: 200, max: 800, default: 300, unit: 'px',
    keywords: ['profile', 'width', 'size', 'resize', 'sash', 'splitter'],
    description: 'Default width of Column Profile on either side. Drag the edge facing the grid to resize the panel in one query tab. Double-click that edge to follow this setting again. The panel takes at most half the room the results leave beside Pivot, and at least 200 px where the results have room for it, so the grid keeps room.'
  },
  {
    key: 'queryResults.grid.columnProfileSelectedOnly', page: 'queryResults.sqlServer.grid', group: 'Grid display', label: 'Show only the selected columns in the column profile', type: 'boolean', default: false,
    keywords: ['profile', 'selected', 'selection', 'columns', 'filter', 'peek'],
    description: 'The column profile panel lists only the columns the grid\'s selection covers, following it as it changes, instead of every column. Either way the cards of the selected columns are highlighted, and holding Ctrl (⌘ on macOS) with the pointer over the panel shows the other list for as long as it is held. Each query tab follows this default until you toggle Selected Columns Only in that tab.'
  },
  {
    key: 'queryResults.grid.filterPopupWidth', page: 'queryResults.sqlServer.grid', group: 'Grid display', label: 'Column filter width', title: 'Column filter popup width', type: 'integer', min: 340, max: 900, default: 440, unit: 'px',
    keywords: ['filter', 'funnel', 'popup', 'popover', 'size', 'resize', 'width'],
    description: 'The width of the column filter that a header\'s funnel or Filter Column Values opens. Dragging the filter\'s corner grip sets it. The filter shrinks to fit a small window.'
  },
  {
    key: 'queryResults.grid.filterPopupHeight', page: 'queryResults.sqlServer.grid', group: 'Grid display', label: 'Column filter height', title: 'Column filter popup height', type: 'integer', min: 0, max: 1200, default: 0, unit: 'px', hint: '0 = fit to contents',
    keywords: ['filter', 'funnel', 'popup', 'popover', 'size', 'resize', 'height'],
    description: 'The height of the column filter that a header\'s funnel or Filter Column Values opens; a taller filter shows more values. 0 fits it to its contents. Dragging the filter\'s corner grip sets it, at least 240 px. The filter shrinks to fit a small window.'
  },
  {
    key: 'queryResults.grid.copyColumnHeaders', page: 'queryResults.sqlServer.grid', group: 'Copy and save', label: 'Include column headers when copying the results', type: 'boolean', default: false,
    keywords: ['headers', 'copy', 'clipboard', 'column names'],
    description: 'Copy starts with a row of column names, in the results grid and in every other grid that copies its rows. Copy with Headers always includes them.'
  },
  {
    key: 'queryResults.grid.copyMultiline', page: 'queryResults.sqlServer.grid', group: 'Copy and save', label: 'Line breaks and tabs when copying multiple cells', type: 'enum',
    values: [{ value: 'flatten', label: 'Replace with spaces' }, { value: 'quote', label: 'Quote for spreadsheets' }, { value: 'raw', label: 'Retain verbatim (Raw)' }], default: 'flatten',
    keywords: ['copy', 'raw', 'newlines', 'crlf', 'lf', 'tabs', 'whitespace', 'excel', 'quoted', 'tsv', 'multiline'],
    description: 'How Copy handles line breaks and tabs when more than one cell is selected without headers. Replace with spaces keeps unquoted tab-separated rows intact. Quote for spreadsheets wraps multiline cells in double quotes so Excel and Google Sheets keep them in one cell. Retain verbatim copies every character as stored. A single cell copied without headers always copies raw; Copy with Headers always replaces line breaks and tabs with spaces.'
  },
  {
    key: 'queryResults.grid.saveColumnHeaders', page: 'queryResults.sqlServer.grid', group: 'Copy and save', label: 'Include column headers when saving the results', type: 'boolean', default: true,
    keywords: ['headers', 'csv', 'export', 'save', 'column names'],
    description: 'Save Results As (CSV and tab-delimited text) starts with a row of column names, from the results grid and from every other grid that saves its rows. JSON always names its keys.'
  },
  {
    key: 'queryResults.grid.discardResults', page: 'queryResults.sqlServer.grid', group: 'Limits and memory', label: 'Discard results after execution', type: 'boolean', default: false,
    applies: 'nextExecution', keywords: ['discard', 'no results', 'rows', 'timing', 'profile', 'memory', 'large', 'million'],
    description: 'Every query, in every query tab, runs and has its rows read from the server, but none is kept or shown: the Messages tab says how many result sets and rows were read. Execution plans and client statistics are still collected. For timing a large query without spending memory on its rows; turn it off again to see results.'
  },
  {
    key: 'queryResults.grid.maxResultSets', page: 'queryResults.sqlServer.grid', group: 'Limits and memory', label: 'Result sets kept per execution', title: 'Maximum result sets kept per execution', type: 'integer', min: 1, max: 1000, default: 1000,
    applies: 'nextExecution', keywords: ['result sets', 'limit', 'max result sets', 'result set limit'],
    description: 'Result sets after this many still run and are counted, but their rows are not kept; the Messages tab says so.'
  },
  {
    key: 'queryResults.grid.maxRows', page: 'queryResults.sqlServer.grid', group: 'Limits and memory', label: 'Rows kept per execution', title: 'Maximum rows kept per execution', type: 'integer', min: 0, max: 2_147_483_647, default: 0, hint: '0 = no limit',
    applies: 'nextExecution', keywords: ['rows', 'limit', 'truncated', 'large', 'million', 'top', 'max rows', 'row limit', 'rows kept'],
    description: 'Rows after this many, counted over every result set of one execution, are still read and counted, but not kept; the grid says how many of how many it shows. The query itself is not changed, so the server still returns every row.'
  },
  {
    key: 'queryResults.grid.maxTextChars', page: 'queryResults.sqlServer.grid', group: 'Limits and memory', label: 'Maximum characters retrieved (non-XML data)', title: 'Maximum non-XML characters retrieved per cell', type: 'integer', min: 1, max: 2_097_152, default: 65_535, unit: 'chars',
    applies: 'nextExecution', keywords: ['characters', 'text', 'truncate', 'cap', 'limit', 'varchar', 'nvarchar', 'non-xml', 'cell'],
    description: 'Maximum characters kept per non-XML text cell (char, varchar, nchar, nvarchar, text, ntext, sql_variant, vector). Longer values are truncated at this limit and still count toward the result memory limit and the 8 MiB per-row limit.'
  },
  {
    key: 'queryResults.grid.maxDocumentChars', page: 'queryResults.sqlServer.grid', group: 'Limits and memory', label: 'Maximum characters retrieved (XML and JSON data)', title: 'Maximum XML and JSON characters retrieved per cell', type: 'integer', min: 1, max: 4_194_304, default: 2_097_152, unit: 'chars',
    applies: 'nextExecution', keywords: ['xml', 'json', 'document', 'characters', 'truncate', 'cap', 'limit', 'for xml', 'for json', 'cell'],
    description: 'Maximum characters kept per XML or JSON cell (xml, json, FOR XML, FOR JSON, and BigQuery JSON, STRUCT, ARRAY and GEOGRAPHY). Longer values are truncated at this limit and still count toward the result memory limit and the 8 MiB per-row limit. Execution plan XML keeps at least 2,097,152 characters.'
  },
  {
    key: 'queryResults.grid.maxBinaryBytes', page: 'queryResults.sqlServer.grid', group: 'Limits and memory', label: 'Maximum bytes retrieved (binary data)', title: 'Maximum binary bytes retrieved per cell', type: 'integer', min: 1, max: 4_194_304, default: 32_766, unit: 'bytes',
    applies: 'nextExecution', keywords: ['binary', 'varbinary', 'image', 'bytes', 'hex', 'truncate', 'cap', 'limit', 'cell'],
    description: 'Maximum raw bytes kept per binary cell (binary, varbinary, image, CLR UDT, and BigQuery BYTES). Longer values are truncated at this limit and still count toward the result memory limit and the 8 MiB per-row limit.'
  },
  {
    key: 'queryResults.grid.memoryLimitGiB', page: 'queryResults.sqlServer.grid', group: 'Limits and memory', label: 'Result memory limit', type: 'integer', min: 0, max: 1024, default: 0, unit: 'GiB', hint: '0 = automatic',
    applies: 'immediately', keywords: ['memory', 'budget', 'limit', 'rows', 'truncated', 'large', 'million'],
    description: 'How much memory all query results may hold together; one query may use half of it. Automatic is a quarter of the computer\'s memory, at least 256 MiB and at most 16 GiB. A limit set here is used as it is, up to three quarters of the computer\'s memory. Rows past the limit are still read and counted, but not kept. A change applies at once: lowering the limit below what results hold keeps them, and stores nothing more until enough are closed. Sorting, filtering, pivoting or profiling a result takes its working memory from the same limit, so a result that fills its share leaves no room for them. Closing results may keep the memory they used for new results instead of giving it back to the computer: Varia gives memory back after a close, once more than 64 MiB has been closed, or the last results are, and what remains is no more than has been closed since it last gave memory back, and no more than 8 GiB unless memory runs short, because giving memory back pauses Varia while it moves what stays, about a second for every 8 GiB that stays; with a limit over 8 GiB, results that stay stored past 8 GiB can keep the memory of closed results until enough of them are closed.'
  },
  { key: 'queryResults.plan.outline', page: 'queryResults.sqlServer.grid', group: 'Execution plan', label: 'Show outline', title: 'Show execution plan outline', type: 'boolean', default: true, description: 'Show the searchable, keyboard accessible operator outline.' },
  { key: 'queryResults.plan.properties', page: 'queryResults.sqlServer.grid', group: 'Execution plan', label: 'Show properties', title: 'Show execution plan properties', type: 'boolean', default: true, description: 'Show properties for the selected statement or operator.' },
  { key: 'queryResults.plan.minimap', page: 'queryResults.sqlServer.grid', group: 'Execution plan', label: 'Show minimap', title: 'Show execution plan minimap', type: 'boolean', default: true, description: 'Show a bounded overview of the plan and its viewport while part of the plan is out of view.' },
  { key: 'queryResults.plan.rowFlow', page: 'queryResults.sqlServer.grid', group: 'Execution plan', label: 'Show row flow', title: 'Show execution plan row flow', type: 'boolean', default: true, description: 'Label edges with actual, estimated, unavailable or partial live rows.' },
  { key: 'queryResults.plan.outlineWidth', page: 'queryResults.sqlServer.grid', group: 'Execution plan', label: 'Outline width', title: 'Execution plan outline width', type: 'integer', min: 120, max: 600, default: 220, unit: 'px', description: 'Preferred outline width in pixels. The pane shrinks to fit a small window.' },
  { key: 'queryResults.plan.propertiesWidth', page: 'queryResults.sqlServer.grid', group: 'Execution plan', label: 'Properties width', title: 'Execution plan properties width', type: 'integer', min: 140, max: 600, default: 260, unit: 'px', description: 'Preferred properties width in pixels. The pane shrinks to fit a small window.' },
  {
    key: 'queryResults.compare.layout', page: 'queryResults.sqlServer.grid', group: 'Comparisons', label: 'Show a comparison as', title: 'Comparison layout', type: 'enum',
    values: [{ value: 'entry', label: 'One row per entry' }, { value: 'unified', label: 'Two rows (−/+)' }], default: 'entry',
    keywords: ['compare', 'comparison', 'diff', 'differences', 'layout', 'one row', 'two rows', 'unified', 'old', 'new'],
    description: 'How a new comparison draws its rows. One row per entry, the default, shows a changed row once, each changed value as old → new. Two rows shows a changed row as its old row (−) and its new row (+), with the changed values colored. A comparison too wide for one row per entry (more than 2,046 compared columns) shows two rows. The Layout button in a comparison toolbar changes that comparison only.'
  },
  {
    key: 'queryResults.compare.rows', page: 'queryResults.sqlServer.grid', group: 'Comparisons', label: 'Rows of a comparison', title: 'Comparison rows', type: 'enum',
    values: [{ value: 'all', label: 'All rows' }, { value: 'changes', label: 'Changes only' }], default: 'all',
    keywords: ['compare', 'comparison', 'diff', 'differences', 'rows', 'changes', 'unchanged', 'context', 'hide'],
    description: 'Which rows a new comparison keeps. All rows, the default, keeps unchanged rows too, uncolored. Changes only keeps the changed, added and removed rows, with a dashed rule where unchanged rows were left out. The Rows button in a comparison toolbar changes that comparison only.'
  }
] as const satisfies readonly SettingDef[]
