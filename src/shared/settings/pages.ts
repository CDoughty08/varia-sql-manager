import { bothProviders, type ProviderId } from '../providers'
import { activeHintSettings } from './query-hints'

const bigQueryOnly: readonly ProviderId[] = ['bigquery']
import type { SettingPage } from './types'

/**
 * The Options tree in SSMS 22's order, one node a line. Pages added later go where SSMS has them: Environment ›
 * General, AutoRecover, Documents, Fonts and Colors, Shortcuts (SSMS's Keyboard), then Varia's own Live Data and Object Explorer; Text Editor › General, Editor
 * Tab and Status Bar, Transact-SQL; Varia's own Activity Monitor last. tests/settings-catalog.test.ts's `expectedTree` lists the same tree.
 */
export const settingPages = [
  { id: 'environment', providers: bothProviders, title: 'Environment' },
  { id: 'environment.general', providers: bothProviders, title: 'General', parent: 'environment', layout: 'form', provider: 'theme' },
  { id: 'environment.autoRecover', providers: bothProviders, title: 'AutoRecover', parent: 'environment', layout: 'form', description: 'Copies of queries with unsaved changes, offered after Varia SQL Manager closes unexpectedly.' },
  { id: 'environment.documents', providers: bothProviders, title: 'Documents', parent: 'environment', layout: 'form', sections: [{ label: 'Startup' }, { label: 'Files changed outside Varia' }, { label: 'Saving' }] },
  { id: 'environment.fontsAndColors', providers: bothProviders, title: 'Fonts and Colors', parent: 'environment', layout: 'form', description: 'Colors come from the color theme (View › Theme).', sections: [{ label: 'Text Editor' }] },
  { id: 'environment.shortcuts', providers: bothProviders, title: 'Shortcuts', parent: 'environment', layout: 'shortcuts', description: 'Keyboard and mouse shortcuts: the defaults, your changes, and the scope each works in. Changes apply when you choose OK. Copy on a row copies its columns as shown.' },
  { id: 'environment.productUpdates', providers: bothProviders, title: 'Product Updates', parent: 'environment', layout: 'form', description: 'How Varia SQL Manager finds, downloads and installs new releases.' },
  { id: 'environment.liveData', title: 'Live Data', parent: 'environment', layout: 'form', description: 'Live views, such as the Activity Monitor and Fleet Job Activity: when they pause while hidden, how much chart history they keep, and how Fleet Job Activity Monitor reads its servers.', sections: [{ label: 'Hidden views', description: 'Live views in tabs that are not shown, or in a minimized window.' }, { label: 'Object Explorer' }, { label: 'Charts' }, { label: 'Fleet Job Activity', description: 'How many servers Fleet Job Activity Monitor reads at once, and how often.' }] },
  { id: 'environment.objectExplorer', title: 'Object Explorer', parent: 'environment', layout: 'form' },
  { id: 'environment.network', providers: bothProviders, title: 'Network', parent: 'environment', layout: 'form', description: 'How Varia SQL Manager reaches BigQuery, Microsoft Entra sign-in and its update checks through a proxy. New requests use a change at once; open connections keep theirs until they close.',
    sections: [{ label: 'Default route', description: 'What every kind of traffic uses unless Per use says otherwise.' }, { label: 'Per use', description: 'Each kind of traffic can take its own route.' }] },
  { id: 'environment.connections', providers: bothProviders, title: 'Connections', parent: 'environment', layout: 'form', description: 'How remembered connection targets reconnect when the workspace opens.' },
  { id: 'environment.queryHistory', providers: bothProviders, title: 'Query History', parent: 'environment', layout: 'form', description: 'Opt-in encrypted local history of executed SQL Server and BigQuery queries. When OS disk encryption is unavailable, history stays strictly in memory for the current session.' },
  { id: 'textEditor', providers: bothProviders, title: 'Text Editor' },
  { id: 'textEditor.general', providers: bothProviders, title: 'General', parent: 'textEditor', layout: 'form', sections: [{ label: 'Settings' }, { label: 'Display' }] },
  { id: 'textEditor.editorTabAndStatusBar', providers: bothProviders, title: 'Editor Tab and Status Bar', parent: 'textEditor', layout: 'propertyGrid', description: 'Active tab emphasis, query dialect icons, and the query window\'s status bar.' },
  { id: 'textEditor.transactSql', title: 'Transact-SQL', parent: 'textEditor' },
  { id: 'textEditor.transactSql.general', title: 'General', parent: 'textEditor.transactSql', layout: 'form', sections: [{ label: 'Settings' }, { label: 'Display' }] },
  { id: 'textEditor.transactSql.intelliSense', title: 'IntelliSense', parent: 'textEditor.transactSql', layout: 'form', sections: [{ label: 'IntelliSense' }] },
  { id: 'textEditor.transactSql.tabs', title: 'Tabs', parent: 'textEditor.transactSql', layout: 'form', sections: [{ label: 'Tab' }] },
  { id: 'textEditor.googleSql', providers: bigQueryOnly, title: 'GoogleSQL', parent: 'textEditor' },
  { id: 'textEditor.googleSql.general', providers: bigQueryOnly, title: 'General', parent: 'textEditor.googleSql', layout: 'form', description: 'BigQuery query tabs.' },
  {
    id: 'textEditor.monacoAdvanced', providers: bothProviders, title: 'Monaco Advanced', parent: 'textEditor', layout: 'form',
    description: 'Fine-grained Monaco editor appearance, highlighting, guides, minimap, and editing behavior. Changes apply to all query editors immediately.',
    sections: [
      { label: 'Highlights & Selection', description: 'Matching text highlights, bracket pairs, and active line styling.' },
      { label: 'Cursor & Caret', description: 'Caret shape, blink animation, scrolling margin, and multi-cursor behavior.' },
      { label: 'Display & Typography', description: 'Line spacing, ligatures, whitespace, control characters, and vertical ruler.' },
      { label: 'Guides, Folding & Sticky Scroll', description: 'Indent guides, bracket guides, code folding, and sticky scope headers.' },
      { label: 'Minimap & Scrolling', description: 'Script overview minimap and smooth or fast scroll behavior.' },
      { label: 'Line Numbers & Word Wrap', description: 'Gutter numbering modes and line-wrapping behavior.' },
      { label: 'Editing, Auto-Closing & Find', description: 'Auto-closing delimiters, line clipboard, IntelliSense triggers, and Find behavior.' }
    ]
  },
  {
    id: 'textEditor.sqlFormatting', providers: bothProviders, title: 'SQL Formatting', parent: 'textEditor', layout: 'form',
    description: 'Configure all-dialect SQL formatting profiles, dialect-split rules, live preview, folder trust, and engine behavior for SQL Server and BigQuery.',
    sections: [
      { label: 'Engine behavior', description: 'Safety verification, lint mode, rewrite confirmation, and automatic formatting triggers kept outside profiles.' }
    ]
  },
  ...activeHintSettings.pages,
  { id: 'queryExecution', title: 'Query Execution' },
  { id: 'queryExecution.general', providers: bothProviders, title: 'General', parent: 'queryExecution', layout: 'form', description: 'Statement-at-caret execution options shared by SQL Server and BigQuery.' },
  { id: 'queryExecution.sqlServer', title: 'SQL Server', parent: 'queryExecution' },
  { id: 'queryExecution.sqlServer.general', title: 'General', parent: 'queryExecution.sqlServer', layout: 'form' },
  { id: 'queryExecution.sqlServer.advanced', title: 'Advanced', parent: 'queryExecution.sqlServer', layout: 'form' },
  { id: 'queryExecution.bigQuery', providers: bigQueryOnly, title: 'BigQuery', parent: 'queryExecution' },
  { id: 'queryExecution.bigQuery.cost', providers: bigQueryOnly, title: 'Cost', parent: 'queryExecution.bigQuery', layout: 'form', description: 'Estimates come from a free dry run before Execute. Prices are on-demand estimates: projects that use reserved capacity are not billed per byte.',
    sections: [{ label: 'Prompt', description: 'Execute asks before running only in these cases.' }, { label: 'Limit', description: 'The hard guard: BigQuery fails a job past it, at no charge.' }, { label: 'Estimates' }] },
  { id: 'queryExecution.bigQuery.sessions', providers: bigQueryOnly, title: 'Sessions', parent: 'queryExecution.bigQuery', layout: 'form', description: 'Each BigQuery query tab runs in its own BigQuery session, created by its first execution at no charge, so temporary tables, variables and transactions carry across executions. Temporary tables are billed as storage until the session ends: when the tab closes or disconnects (unless a job in it is left running), or after 24 hours idle (7 days at most).' },
  {
    id: 'queryExecution.safety',
    providers: bothProviders,
    title: 'Safety & Guardrails',
    parent: 'queryExecution',
    layout: 'form',
    description: 'Configure environment-aware execution confirmation prompts and Read-Only tab enforcement for SQL Server and BigQuery.',
    sections: [
      { label: 'Environment guardrails', description: 'Choose which statement categories ask for confirmation before running on connections with an Environment tag.' },
      { label: 'Confirmation options', description: 'Additional confirmation safeguards and local temporary object exemptions.' },
      { label: 'Read-Only mode', description: 'Backend-enforced Read-Only tab restrictions.' }
    ]
  },
  { id: 'queryResults', title: 'Query Results' },
  { id: 'queryResults.sqlServer', title: 'SQL Server', parent: 'queryResults' },
  { id: 'queryResults.sqlServer.grid', title: 'Results to Grid', parent: 'queryResults.sqlServer', layout: 'form', sections: [{ label: 'Grid display', description: 'How results look in the grid.' }, { label: 'Copy and save' }, { label: 'Limits and memory', description: 'Rows past a limit are still read and counted, but not kept.' }, { label: 'Execution plan', description: 'The panes beside a graphical execution plan.' }, { label: 'Comparisons', description: 'How Compare shows the differences between two results.' }] },
  { id: 'queryResults.bigQuery', providers: bigQueryOnly, title: 'BigQuery', parent: 'queryResults' },
  { id: 'queryResults.bigQuery.results', providers: bigQueryOnly, title: 'Results', parent: 'queryResults.bigQuery', layout: 'form', description: 'Where the rows of a BigQuery result live: in memory, as with SQL Server, or windowed in the result table BigQuery keeps and read as the grid scrolls, which costs nothing.' },
  { id: 'objectExplorer', title: 'SQL Server Object Explorer' },
  { id: 'objectExplorer.commands', title: 'Commands', parent: 'objectExplorer', layout: 'propertyGrid' },
  { id: 'objectExplorer.scripting', title: 'Scripting', parent: 'objectExplorer', layout: 'propertyGrid' },
  { id: 'activityMonitor', title: 'Activity Monitor', layout: 'form', description: 'What a new Activity Monitor starts with, and when its tiles warn.', sections: [{ label: 'New monitors' }, { label: 'Thresholds', description: 'When the overview tiles warn.' }] },
  { id: 'integrationServices', title: 'SQL Server Integration Services' },
  { id: 'integrationServices.general', title: 'General', parent: 'integrationServices', layout: 'form', description: 'How Varia follows the SSIS Catalog (SSISDB) as it changes, and SSIS Studio workspace options.', sections: [{ label: 'Object Explorer' }, { label: 'Operations', description: 'The Operations view of the SSIS Catalog.' }, { label: 'Run history', description: 'The run history chart on a package\'s runs and on a run\'s page.' }, { label: 'SSIS Studio', description: 'Authoring, scripting, and packaging Integration Services projects inside Varia.' }] },
  { id: 'integrationServices.remoteHost', title: 'Remote Execution Host', parent: 'integrationServices', layout: 'form', description: 'Opt-in Windows TLS 1.3 + mTLS host (Varia.SsisRemoteHost) that lets paired macOS, Linux, and remote Windows Varia clients execute, validate, and inspect packages with this machine\'s native SSIS runtime.' }
] as const satisfies readonly SettingPage[]
