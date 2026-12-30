// Every icon the workbench draws, by id: a codicon (the icon font bundled with Monaco) for generic actions and states, or
// one of Varia's own stroke icons for database objects. The renderer draws them only through Icon.tsx (or
// `codiconClass` where Monaco takes a class name), and catalogues name icons only by these ids, so a node, command or
// document kind cannot point at a glyph that does not exist. docs/icons.md is generated from this file
// (npx vitest run tests/icons.test.ts -u). Erasable TypeScript, so Node's type stripping can load it with the catalogues.

/** A rounded square that the stylesheet fills with the color its icon names. */
const colorChip = 'M4.5 3.5h7a1 1 0 0 1 1 1v7a1 1 0 0 1-1 1h-7a1 1 0 0 1-1-1v-7a1 1 0 0 1 1-1Z'

/**
 * Varia's icons, drawn to codicon metrics: a 16 px grid with the drawing inside 1-15 px, `iconStroke` px strokes with
 * round caps and joins, `currentColor`, no fills (only the highlight chips are filled, by styles.css). Straight lines sit on half pixels, so they are sharp at 100 % zoom where
 * the icon's box starts on a whole pixel, which is why the document tab strip rounds each tab's name up to whole pixels.
 * An id here replaces the codicon of the same name (server, database, table, key): objects look the same in Object
 * Explorer, menus, the palette and dialogs.
 */
export const svgIcons = {
  varia: { path: 'M13.5 4c0 .97-2.46 1.75-5.5 1.75S2.5 4.97 2.5 4 4.96 2.25 8 2.25s5.5.78 5.5 1.75ZM2.5 4v8c0 .97 2.46 1.75 5.5 1.75s5.5-.78 5.5-1.75V4M5.5 7.5 8 11.5l2.5-4', use: 'The brand mark in the title bar.' },
  server: { path: 'M3.5 2.5h9a1 1 0 0 1 1 1v2a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1v-2a1 1 0 0 1 1-1ZM3.5 9.5h9a1 1 0 0 1 1 1v2a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1v-2a1 1 0 0 1 1-1ZM4.5 4.5h1M4.5 11.5h1', use: 'Servers: Object Explorer\'s server nodes, saved and discovered connections.' },
  database: { path: 'M13.5 4c0 .97-2.46 1.75-5.5 1.75S2.5 4.97 2.5 4 4.96 2.25 8 2.25s5.5.78 5.5 1.75ZM2.5 4v8c0 .97 2.46 1.75 5.5 1.75s5.5-.78 5.5-1.75V4M2.5 8c0 .97 2.46 1.75 5.5 1.75s5.5-.78 5.5-1.75', use: 'Databases, and query documents.' },
  'query-tsql': { path: 'M11.5 4c0 .97-2.01 1.75-4.5 1.75S2.5 4.97 2.5 4 4.51 2.25 7 2.25s4.5.78 4.5 1.75ZM2.5 4v7.5c0 .97 2.01 1.75 4.5 1.75.95 0 1.83-.11 2.55-.31M2.5 7.75c0 .97 2.01 1.75 4.5 1.75.7 0 1.36-.06 1.95-.17M11.5 4v3.5M10.5 9l3 2-3 2', use: 'Transact-SQL (SQL Server) query document tabs.' },
  'query-bigquery': { path: 'M11.5 7a4.5 4.5 0 1 1-9 0 4.5 4.5 0 0 1 9 0ZM10.2 10.2l3.5 3.5M4.5 8.5h5M5.5 8.5v-2M7.5 8.5v-3.5M9.5 8.5v-2.5', use: 'GoogleSQL (BigQuery) query document tabs.' },
  'query-cross-engine': { path: 'M7.5 4.25c0 .69-1.12 1.25-2.5 1.25S2.5 4.94 2.5 4.25 3.62 3 5 3s2.5.56 2.5 1.25ZM2.5 4.25v6c0 .69 1.12 1.25 2.5 1.25s2.5-.56 2.5-1.25v-6M9.5 12.5v-4M11.5 12.5v-7M13.5 12.5v-3', use: 'Cross-Engine query document tabs.' },
  table: { path: 'M3.5 2.5h9a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1v-9a1 1 0 0 1 1-1ZM2.5 6.5h11M2.5 10.5h11M6.5 6.5v7', use: 'Tables and table types, the table designer, and Both mode in the results toolbar search box.' },
  view: { path: 'M3.5 2.5h9a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1v-9a1 1 0 0 1 1-1ZM2.5 5.5h11M4.5 9.5c1-1.33 2.17-2 3.5-2s2.5.67 3.5 2c-1 1.33-2.17 2-3.5 2s-2.5-.67-3.5-2ZM8 9.5h.01', use: 'Views.' },
  procedure: { path: 'M4.5 1.5h5l3 3v9a1 1 0 0 1-1 1h-7a1 1 0 0 1-1-1v-11a1 1 0 0 1 1-1ZM9.5 1.5v3h3M6.5 7.5v4.5l3.5-2.25Z', use: 'Stored procedures.' },
  key: { path: 'M7 7.5a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0ZM7 7.5h6.5M11.5 7.5v2M13.5 7.5v1.5', use: 'Keys: primary-key columns, credentials, asymmetric, symmetric and column keys.' },
  'key-arrow': { path: 'M7 7.5a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0ZM7 7.5h6.5M9.5 7.5v2M11 5l2.5 2.5-2.5 2.5', use: 'Foreign keys and their columns.' },
  login: { path: 'M10.5 5a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0ZM3.5 13.5V13a4.5 4 0 0 1 9 0v.5', use: 'Logins.' },
  role: { path: 'M8 5.5a2 2 0 1 1-4 0 2 2 0 0 1 4 0ZM2.5 13.5v-1a3.5 3.5 0 0 1 7 0v1M10 3.5a2 2 0 0 1 0 4M11 9.2a3.5 3.5 0 0 1 2.5 3.3v1', use: 'Server, database and application roles.' },
  shield: { path: 'M8 1.5l5.5 2v4c0 3.25-2.25 5.5-5.5 7-3.25-1.5-5.5-3.75-5.5-7v-4ZM5.5 8l2 2 3-3.5', use: 'Audits, audit specifications, security policies.' },
  'execution-plan': { path: 'M2.5 2.5h4v4h-4ZM9.5 2.5h4v4h-4ZM9.5 9.5h4v4h-4ZM6.5 4.5h3M7.5 4.5v7h2', use: 'Execution plan documents.' },
  'plan-history': { path: 'M2.5 2.5v4h4M2.5 6.5a6 6 0 1 1 0 3.5M8.5 5v3.5l2.5 1.5', use: 'Plan History document and command.' },
  'execution-plan-actual': { path: 'M2.5 2.5h4v4h-4ZM9.5 9.5h4v4h-4ZM6.5 4.5h1v7h2M9.5 4.5l1.5 1.5 3-3', use: 'Include Actual Execution Plan toggle and menu item.' },
  'execution-plan-live': { path: 'M9.5 8a1.5 1.5 0 1 1-3 0 1.5 1.5 0 1 1 3 0ZM5.2 5.2a4 4 0 0 0 0 5.6M10.8 5.2a4 4 0 0 1 0 5.6M3.6 3.6a6.2 6.2 0 0 0 0 8.8M12.4 3.6a6.2 6.2 0 0 1 0 8.8', use: 'Include Live Execution Plan toggle and menu item.' },
  'execution-plan-estimated': { path: 'M2.5 4V2.5H4M5 2.5H6.5V4M2.5 5V6.5H4M5 6.5H6.5V5M9.5 11V9.5H11M12 9.5H13.5V11M9.5 12V13.5H11M12 13.5H13.5V12M7.5 4.5h1M7.5 6.5v2M7.5 10.5v1h1', use: 'Display Estimated Execution Plan action and menu item.' },
  'plan-join': { path: 'M2.5 3.5h4v4h-4ZM2.5 9.5h4v3h-4ZM6.5 5.5h3v6h-3M9.5 8.5h4M11.5 6.5l2 2-2 2', use: 'Execution plan joins and nested loops.' },
  'plan-sort': { path: 'M3.5 2.5v11M1.5 11.5l2 2 2-2M7.5 3.5h2M7.5 6.5h4M7.5 9.5h6M7.5 12.5h6', use: 'Execution plan sorting.' },
  'plan-filter': { path: 'M2.5 2.5h11v3l-4 4v4h-3v-4l-4-4Z', use: 'Execution plan filters and assertions.' },
  'plan-aggregate': { path: 'M12.5 2.5h-9l5 5.5-5 5.5h9M11.5 2.5v2M11.5 11.5v2', use: 'Execution plan aggregation.' },
  'plan-parallel': { path: 'M1.5 8.5h3v-5h6v10h-6v-5M7.5 8.5h6M10.5 3.5h3M10.5 13.5h3', use: 'Execution plan parallel exchanges.' },
  'plan-compute': { path: 'M3.5 2.5h9v11h-9ZM5.5 5.5h5M5.5 8.5h1M9.5 8.5h1M5.5 11.5h1M9.5 11.5h1', use: 'Execution plan scalar and constant computations.' },
  'plan-warning': { path: 'M7.5 2.5l6 11h-12ZM7.5 6.5v3M7.5 11v1', use: 'Execution plan graph: the corner of an operator with a warning.' },
  victim: { path: 'M13.5 8a5.5 5.5 0 1 1-11 0 5.5 5.5 0 0 1 11 0ZM6 6l4 4M10 6l-4 4', use: 'Deadlock graph: the victim badge of a process.' },
  deadlock: { path: 'M2.5 6.5h4v3h-4ZM9.5 6.5h4v3h-4ZM4.5 6.5v-4h7v4M10 5l1.5 1.5L13 5M11.5 9.5v4h-7v-4M3 11l1.5-1.5L6 11', use: 'Recent Deadlocks and deadlock graphs (two processes, each waiting for the other).' },
  'agent-job': { path: 'M13.5 8a5.5 5.5 0 1 1-11 0 5.5 5.5 0 0 1 11 0ZM7.5 4.5v4h3', use: 'SQL Server Agent: jobs, and Object Explorer\'s running-jobs chip.' },
  'ssis-package': { path: 'M1.5 3.5h13v2h-13ZM2.5 5.5h11v8h-11ZM5.5 9.5h4.5M8.5 8l1.5 1.5-1.5 1.5', use: 'Integration Services packages, Integration Services Operations and the SSIS Studio workspace.' },
  'ssis-dataflow': { path: 'M2.5 2.5h4v4h-4ZM9.5 2.5h4v4h-4ZM9.5 9.5h4v4h-4ZM6.5 4.5h3M7.5 4.5v7h2', use: 'SSIS Studio: Data Flow tasks and pipeline surfaces.' },
  'ssis-controlflow': { path: 'M2.5 2.5h4v4h-4ZM9.5 9.5h4v4h-4ZM6.5 4.5h5v5M9.5 7.5l2 2 2-2', use: 'SSIS Studio: Control Flow tasks and precedence constraints.' },
  'ssis-container': { path: 'M2.5 2.5h11v11h-11ZM2.5 5.5h11M4.5 8.5h3v3h-3ZM9.5 8.5h2v3h-2Z', use: 'SSIS Studio: Sequence, For Loop, and Foreach Loop containers.' },
  'ssis-expression': { path: 'M6.5 3.5c-1.2 0-1.8.8-2 2l-1 7M2.5 7.5h4.5M9.5 6.5l4 5M13.5 6.5l-4 5', use: 'SSIS Studio: expression indicators (fx) and the Expression Editor.' },
  'ssis-parameters': { path: 'M2.5 3.5h11M2.5 7.5h11M2.5 11.5h11M5.5 2.5v2M10.5 6.5v2M6.5 10.5v2', use: 'SSIS Studio: project and package parameters.' },
  'ssis-deploy': { path: 'M7.5 10.5v-8M4.5 5.5l3-3 3 3M2.5 10.5v3h10v-3', use: 'SSIS Studio: deploy project (.ispac) to SSISDB.' },
  'ssis-import': { path: 'M7.5 2.5v8M4.5 7.5l3 3 3-3M2.5 10.5v3h10v-3', use: 'SSIS Studio: import a project from SSISDB or a local .ispac archive.' },
  'ssis-solution': { path: 'M2.5 3.5h11v4h-11ZM2.5 9.5h5v4h-5ZM8.5 9.5h5v4h-5Z', use: 'SSIS Studio: multi-project solutions (.sln / .slnx).' },
  'ssis-project': { path: 'M2.5 3.5h4l1.5 2h5.5v8h-11ZM5.5 8.5h5M5.5 11.5h3.5', use: 'SSIS Studio: projects (.dtproj).' },
  'ssis-script': { path: 'M5.5 4.5l-3 3.5 3 3.5M10.5 4.5l3 3.5-3 3.5M9 3.5l-2 9', use: 'SSIS Studio: C# Script Task and Script Component editors.' },
  'ssis-host': { path: 'M2.5 2.5h11v11h-11ZM2.5 5.5h11M5.5 8.5l2 1.5-2 1.5M8.5 11.5h2', use: 'SSIS Studio: native Windows Varia.SsisHost runtime and WinForms editors.' },
  'ssis-workspace-switch': { path: 'M3.5 5.5h9M10.5 3.5l2 2-2 2M12.5 10.5h-9M5.5 8.5l-2 2 2 2', use: 'Toggle between SQL Workbench and SSIS Studio workspaces.' },
  drive: { path: 'M2.5 9.5 4 3.5h8l1.5 6M3.5 9.5h9a1 1 0 0 1 1 1v2a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1v-2a1 1 0 0 1 1-1ZM10.5 11.5h1', use: 'Drives in the server file picker.' },
  'ssis-environment': { path: 'M2.5 3.5h11M2.5 7.5h11M2.5 11.5h7M13.5 11.5a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0Z', use: 'Integration Services environments (planned).' },
  'window-return': { path: 'M8.5 13.5h4a1 1 0 0 0 1-1v-9a1 1 0 0 0-1-1h-9a1 1 0 0 0-1 1v4M2.5 5.5h11M1.5 14.5l6-6M3.5 8.5h4v4', use: 'Move Back into Main Window: its menu items and the button of a popout window (an arrow into a window).' },
  transpose: { path: 'M3.5 2.5h9a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1v-9a1 1 0 0 1 1-1ZM2.5 6.5h4M6.5 2.5v4M9 5.5h1.5a1 1 0 0 1 1 1V9M10.5 8l1 1 1-1M5.5 9v1.5a1 1 0 0 0 1 1H9M8 10.5l1 1-1 1', use: 'Transpose: the results toolbar\'s Transpose button and the Transpose commands.' },
  parse: { path: 'M4.5 1.5h5l3 3v9a1 1 0 0 1-1 1h-7a1 1 0 0 1-1-1v-11a1 1 0 0 1 1-1ZM9.5 1.5v3h3M5.5 9.5l2 2 3-3.5', use: 'Parse: a page with a check mark. A bare check mark in a menu means switched on.' },
  cut: { path: 'M6.5 11.5a2 2 0 1 1-4 0 2 2 0 0 1 4 0ZM13.5 11.5a2 2 0 1 1-4 0 2 2 0 0 1 4 0ZM5.5 9.8l5.5-7.3M10.5 9.8 5 2.5', use: 'Cut (scissors).' },
  pivot: { path: 'M3.5 2.5h9a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1v-9a1 1 0 0 1 1-1ZM2.5 6.5h11M6.5 2.5v11M8.5 10.5h3M10 9l1.5 1.5-1.5 1.5', use: 'Pivot: the results toolbar\'s Pivot toggle and the Pivot command.' },
  bigquery: { path: 'M11.5 7a4.5 4.5 0 1 1-9 0 4.5 4.5 0 0 1 9 0ZM10.2 10.2l3.3 3.3M5.5 8.5v-1M7.5 8.5v-3M9.5 8.5v-2', use: 'BigQuery connections: saved and recent connections in Connect, and BigQuery servers.' },
  'fuzzy-match': { path: 'M2.5 6.5c1.75-1.5 3.5-1.5 5.5 0s3.75 1.5 5.5 0M2.5 10.5c1.75-1.5 3.5-1.5 5.5 0s3.75 1.5 5.5 0', use: 'The Fuzzy Match toggle in Search Objects (an approximately-equal sign).' },
  agent: { path: 'M13.5 8A5.5 5.5 0 1 1 11.5 3.75M13.5 2.5v3h-3M7.5 4.5v4l2 1.5', use: 'SQL Server Agent: Object Explorer\'s Agent node (a clock that comes round again).' },
  'agent-activity': { path: 'M2.5 2.5h11v8h-11ZM5.5 13.5h5M7.5 10.5v3M4.5 7.5h1.5l1-2 2 4 1-2h1.5', use: 'SQL Server Agent: Job Activity Monitor.' },
  'agent-operator': { path: 'M6.5 5a2 2 0 1 1-4 0 2 2 0 0 1 4 0ZM1.5 13.5v-1a3 3 0 0 1 6 0v1M9.5 9.5h5v4h-5ZM9.5 9.5l2.5 2 2.5-2', use: 'SQL Server Agent: operators (a person who is sent mail).' },
  'agent-proxy': { path: 'M6.5 5a2 2 0 1 1-4 0 2 2 0 0 1 4 0ZM1.5 13.5v-1a3 3 0 0 1 6 0v1M9.5 10.5h5M12.5 8.5l2 2-2 2', use: 'SQL Server Agent: proxies (an account a step runs as).' },
  'step-tsql': { path: 'M5.5 4.5 2 8l3.5 3.5M10.5 4.5 14 8l-3.5 3.5M9 3.5l-2 9', use: 'SQL Server Agent: a T-SQL job step in the Steps Flow view (code brackets).' },
  'step-powershell': { path: 'M1.5 3.5h13v9h-13ZM4 6.5l2 1.5-2 1.5M7.5 10.5h3', use: 'SQL Server Agent: a PowerShell job step in the Steps Flow view (a prompt in a terminal).' },
  'step-cmdexec': { path: 'M1.5 2.5h13v11h-13ZM1.5 5.5h13M4 8l1.5 1.5L4 11', use: 'SQL Server Agent: an operating system (CmdExec) job step in the Steps Flow view (a command window).' },
  'step-analysis': { path: 'M2.5 13.5h11M4.5 11.5v-3M7.5 11.5v-6M10.5 11.5v-4', use: 'SQL Server Agent: an Analysis Services job step in the Steps Flow view (bars).' },
  'step-other': { path: 'M3.5 2.5h9v11h-9ZM5.5 5.5h5M5.5 7.5h5M5.5 9.5h3', use: 'SQL Server Agent: a replication or other job step in the Steps Flow view (a page of lines).' },
  'fit-statement': { path: 'M2.5 5.5v-3h3M10.5 2.5h3v3M13.5 10.5v3h-3M5.5 13.5h-3v-3M5.5 6.5h5v3h-5Z', use: 'Fit statement in the execution plan toolbar: one card in a frame.' },
  'row-flow': { path: 'M2.5 4.5h11M11.5 2.5l2 2-2 2M2.5 9.5h11v3h-11Z', use: 'Row flow in the execution plan toolbar: a thin arrow over a thick one.' },
  'dock-left': { path: 'M2.5 3.5h11v9h-11ZM6.5 3.5v9M3.5 6.5h2M3.5 8.5h2M3.5 10.5h2', use: 'Dock a side panel on the left: a window with its left strip marked (the column profile\'s Move to Left).' },
  'dock-right': { path: 'M2.5 3.5h11v9h-11ZM9.5 3.5v9M10.5 6.5h2M10.5 8.5h2M10.5 10.5h2', use: 'Dock a side panel on the right: a window with its right strip marked (the column profile\'s Move to Right).' },
  'agent-schedule': { path: 'M2.5 3.5h11v10h-11ZM2.5 6.5h11M5.5 2v3M10.5 2v3M4.5 9.5h2M7 9.5h2M9.5 9.5h2M4.5 11.5h2M7 11.5h2', use: 'SQL Server Agent: schedules (a calendar page).' },
  'search-cells': { path: 'M2.5 2.5h4v4h-4ZM9.5 2.5h4v4h-4ZM2.5 9.5h4v4h-4ZM9.5 9.5h4v4h-4Z', use: 'Cells mode in the results toolbar search box.' },
  'search-columns': { path: 'M2.5 2.5h4v11h-4ZM9.5 2.5h4v11h-4ZM2.5 5.5h4M9.5 5.5h4', use: 'Columns mode in the results toolbar search box.' },
  'choose-columns': { path: 'M8.5 13.5h-5a1 1 0 0 1-1-1v-9a1 1 0 0 1 1-1h9a1 1 0 0 1 1 1v4M6.5 2.5v11M10.5 2.5v5M9.5 11.5l1.5 1.5 3-3.5', use: 'Choose Columns: the results toolbar\'s column picker and its command (columns with a check).' },
  'highlight-yellow': { path: colorChip, use: 'Highlight › Yellow in the results grid menu: a chip filled with that highlight\'s color.' },
  'highlight-green': { path: colorChip, use: 'Highlight › Green in the results grid menu: a chip filled with that highlight\'s color.' },
  'highlight-blue': { path: colorChip, use: 'Highlight › Blue in the results grid menu: a chip filled with that highlight\'s color.' },
  'highlight-purple': { path: colorChip, use: 'Highlight › Purple in the results grid menu: a chip filled with that highlight\'s color.' },
  'highlight-red': { path: colorChip, use: 'Highlight › Red in the results grid menu: a chip filled with that highlight\'s color.' }
} as const satisfies Record<string, { readonly path: string; readonly use: string }>
export type SvgIconId = keyof typeof svgIcons
/** The stroke width of Varia's icons, in px at the 16 px grid. */
export const iconStroke = 1

/** The codicons Varia draws; tests/icons.test.ts checks each exists in the bundled font. */
export const codiconIcons = [
  'add', 'archive', 'arrow-down', 'arrow-left', 'arrow-right', 'arrow-small-down', 'arrow-swap', 'arrow-up', 'beaker', 'bell', 'bell-slash', 'book', 'bookmark', 'case-sensitive', 'check', 'chevron-down', 'chevron-left', 'chevron-right',
  'chevron-up', 'chrome-maximize', 'chrome-restore', 'circle-filled', 'circle-outline', 'circle-slash', 'circuit-board', 'clear-all', 'clippy', 'close', 'close-all', 'cloud', 'cloud-download', 'code',
  'collapse-all', 'comment', 'copy', 'cursor', 'debug-disconnect', 'debug-pause', 'debug-restart', 'debug-stop', 'device-camera', 'discard', 'edit', 'ellipsis',
  'error', 'expand-all', 'export', 'eye', 'eye-closed', 'file', 'file-code', 'filter', 'filter-filled', 'fold', 'folder', 'folder-library', 'folder-opened', 'git-commit', 'git-compare', 'go-to-file', 'graph',
  'graph-line', 'history', 'info', 'insert', 'json', 'law', 'layers', 'layout', 'link', 'link-external', 'list-flat', 'list-ordered', 'list-tree', 'loading', 'lock', 'mail', 'map',
  'milestone', 'move', 'multiple-windows', 'new-file', 'output', 'package', 'pass', 'person', 'play', 'play-circle', 'plug', 'project', 'pulse', 'record-keys', 'redo', 'references',
  'pin', 'pinned', 'refresh', 'regex', 'remote', 'remove', 'replace', 'save', 'save-all', 'save-as', 'screen-full', 'search', 'settings-gear', 'split-horizontal', 'split-vertical', 'star-empty',
  'star-full', 'stop-circle', 'symbol-color', 'symbol-constant', 'symbol-field', 'symbol-file', 'symbol-function', 'symbol-key', 'symbol-namespace', 'symbol-numeric',
  'symbol-operator', 'symbol-parameter', 'symbol-ruler', 'symbol-snippet', 'symbol-structure', 'symbol-variable', 'sync', 'tag', 'target', 'tools', 'trash',
  'triangle-right', 'type-hierarchy', 'unfold', 'unlock', 'verified',
  'warning', 'watch', 'whitespace', 'whole-word', 'window', 'word-wrap', 'workspace-trusted', 'zap', 'zoom-in', 'zoom-out'
] as const
export type CodiconId = typeof codiconIcons[number]

export type IconId = SvgIconId | CodiconId
export type IconSpec = { readonly source: 'svg'; readonly path: string; readonly use: string } | { readonly source: 'codicon' }

const codiconSet: ReadonlySet<string> = new Set(codiconIcons)
/** Every id, Varia's icons first. */
export const iconIds: readonly IconId[] = [...Object.keys(svgIcons) as SvgIconId[], ...codiconIcons]

/** Whether `value` names an icon; an inherited name such as `toString` does not. */
export function isIconId(value: unknown): value is IconId {
  return typeof value === 'string' && (Object.hasOwn(svgIcons, value) || codiconSet.has(value))
}

/** The icon behind an id, or undefined for a string that is not one. */
export function iconSpec(id: string): IconSpec | undefined {
  if (Object.hasOwn(svgIcons, id)) {
    const icon = svgIcons[id as SvgIconId]
    return { source: 'svg', path: icon.path, use: icon.use }
  }
  return codiconSet.has(id) ? { source: 'codicon' } : undefined
}

/** A codicon's class names, for the places that take a class rather than an element: Monaco decorations, and elements
 *  that are the glyph themselves (the tree's twisties, status badges). */
export function codiconClass(id: CodiconId): string {
  return `codicon codicon-${id}`
}

/** docs/icons.md. */
export function renderIconDocs(): string {
  return [
    '# Icons',
    '',
    'Generated from `src/shared/icons.ts` by `npx vitest run tests/icons.test.ts -u`; do not edit by hand.',
    '',
    'Catalogues (commands, Object Explorer kinds and folders, document kinds, dialog pages) name icons only by these ids, and',
    'the renderer draws them only through `Icon.tsx`. Varia\'s own icons are drawn to codicon metrics: a 16 px grid with the',
    `drawing inside 1-15 px, ${iconStroke} px strokes with round caps and joins, \`currentColor\` and no fills, except the highlight chips, which show their color. Straight lines sit on`,
    'half pixels, so they are sharp at 100 % zoom where the icon\'s box starts on a whole pixel. An id below replaces the codicon of the',
    'same name. Icons are sized with the `--varia-glyph-*` tokens ([metrics](themes/metrics.md)) and coloured',
    'with theme keys; Microsoft\'s SSMS icons are never used.',
    '',
    `## Varia's icons (${Object.keys(svgIcons).length})`,
    '',
    '| Id | Use |',
    '| --- | --- |',
    ...Object.entries(svgIcons).map(([id, icon]) => `| \`${id}\` | ${icon.use} |`),
    '',
    `## Codicons (${codiconIcons.length})`,
    '',
    'From the codicon font bundled with Monaco ([reference](https://microsoft.github.io/vscode-codicons/dist/codicon.html)):',
    '',
    codiconIcons.map(id => `\`${id}\``).join(', ') + '.',
    ''
  ].join('\n')
}
