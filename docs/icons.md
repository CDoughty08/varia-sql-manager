# Icons

Generated from `src/shared/icons.ts` by `npx vitest run tests/icons.test.ts -u`; do not edit by hand.

Catalogues (commands, Object Explorer kinds and folders, document kinds, dialog pages) name icons only by these ids, and
the renderer draws them only through `Icon.tsx`. Varia's own icons are drawn to codicon metrics: a 16 px grid with the
drawing inside 1-15 px, 1 px strokes with round caps and joins, `currentColor` and no fills, except the highlight chips, which show their color. Straight lines sit on
half pixels, so they are sharp at 100 % zoom where the icon's box starts on a whole pixel. An id below replaces the codicon of the
same name. Icons are sized with the `--varia-glyph-*` tokens ([metrics](themes/metrics.md)) and coloured
with theme keys; Microsoft's SSMS icons are never used.

## Varia's icons (72)

| Id | Use |
| --- | --- |
| `varia` | The brand mark in the title bar. |
| `server` | Servers: Object Explorer's server nodes, saved and discovered connections. |
| `database` | Databases, and query documents. |
| `query-tsql` | Transact-SQL (SQL Server) query document tabs. |
| `query-bigquery` | GoogleSQL (BigQuery) query document tabs. |
| `query-cross-engine` | Cross-Engine query document tabs. |
| `table` | Tables and table types, the table designer, and Both mode in the results toolbar search box. |
| `view` | Views. |
| `procedure` | Stored procedures. |
| `key` | Keys: primary-key columns, credentials, asymmetric, symmetric and column keys. |
| `key-arrow` | Foreign keys and their columns. |
| `login` | Logins. |
| `role` | Server, database and application roles. |
| `shield` | Audits, audit specifications, security policies. |
| `execution-plan` | Execution plan documents. |
| `plan-history` | Plan History document and command. |
| `execution-plan-actual` | Include Actual Execution Plan toggle and menu item. |
| `execution-plan-live` | Include Live Execution Plan toggle and menu item. |
| `execution-plan-estimated` | Display Estimated Execution Plan action and menu item. |
| `plan-join` | Execution plan joins and nested loops. |
| `plan-sort` | Execution plan sorting. |
| `plan-filter` | Execution plan filters and assertions. |
| `plan-aggregate` | Execution plan aggregation. |
| `plan-parallel` | Execution plan parallel exchanges. |
| `plan-compute` | Execution plan scalar and constant computations. |
| `plan-warning` | Execution plan graph: the corner of an operator with a warning. |
| `victim` | Deadlock graph: the victim badge of a process. |
| `deadlock` | Recent Deadlocks and deadlock graphs (two processes, each waiting for the other). |
| `agent-job` | SQL Server Agent: jobs, and Object Explorer's running-jobs chip. |
| `ssis-package` | Integration Services packages, Integration Services Operations and the SSIS Studio workspace. |
| `ssis-dataflow` | SSIS Studio: Data Flow tasks and pipeline surfaces. |
| `ssis-controlflow` | SSIS Studio: Control Flow tasks and precedence constraints. |
| `ssis-container` | SSIS Studio: Sequence, For Loop, and Foreach Loop containers. |
| `ssis-expression` | SSIS Studio: expression indicators (fx) and the Expression Editor. |
| `ssis-parameters` | SSIS Studio: project and package parameters. |
| `ssis-deploy` | SSIS Studio: deploy project (.ispac) to SSISDB. |
| `ssis-import` | SSIS Studio: import a project from SSISDB or a local .ispac archive. |
| `ssis-solution` | SSIS Studio: multi-project solutions (.sln / .slnx). |
| `ssis-project` | SSIS Studio: projects (.dtproj). |
| `ssis-script` | SSIS Studio: C# Script Task and Script Component editors. |
| `ssis-host` | SSIS Studio: native Windows Varia.SsisHost runtime and WinForms editors. |
| `ssis-workspace-switch` | Toggle between SQL Workbench and SSIS Studio workspaces. |
| `drive` | Drives in the server file picker. |
| `ssis-environment` | Integration Services environments (planned). |
| `window-return` | Move Back into Main Window: its menu items and the button of a popout window (an arrow into a window). |
| `transpose` | Transpose: the results toolbar's Transpose button and the Transpose commands. |
| `parse` | Parse: a page with a check mark. A bare check mark in a menu means switched on. |
| `cut` | Cut (scissors). |
| `pivot` | Pivot: the results toolbar's Pivot toggle and the Pivot command. |
| `bigquery` | BigQuery connections: saved and recent connections in Connect, and BigQuery servers. |
| `fuzzy-match` | The Fuzzy Match toggle in Search Objects (an approximately-equal sign). |
| `agent` | SQL Server Agent: Object Explorer's Agent node (a clock that comes round again). |
| `agent-activity` | SQL Server Agent: Job Activity Monitor. |
| `agent-operator` | SQL Server Agent: operators (a person who is sent mail). |
| `agent-proxy` | SQL Server Agent: proxies (an account a step runs as). |
| `step-tsql` | SQL Server Agent: a T-SQL job step in the Steps Flow view (code brackets). |
| `step-powershell` | SQL Server Agent: a PowerShell job step in the Steps Flow view (a prompt in a terminal). |
| `step-cmdexec` | SQL Server Agent: an operating system (CmdExec) job step in the Steps Flow view (a command window). |
| `step-analysis` | SQL Server Agent: an Analysis Services job step in the Steps Flow view (bars). |
| `step-other` | SQL Server Agent: a replication or other job step in the Steps Flow view (a page of lines). |
| `fit-statement` | Fit statement in the execution plan toolbar: one card in a frame. |
| `row-flow` | Row flow in the execution plan toolbar: a thin arrow over a thick one. |
| `dock-left` | Dock a side panel on the left: a window with its left strip marked (the column profile's Move to Left). |
| `dock-right` | Dock a side panel on the right: a window with its right strip marked (the column profile's Move to Right). |
| `agent-schedule` | SQL Server Agent: schedules (a calendar page). |
| `search-cells` | Cells mode in the results toolbar search box. |
| `search-columns` | Columns mode in the results toolbar search box. |
| `choose-columns` | Choose Columns: the results toolbar's column picker and its command (columns with a check). |
| `highlight-yellow` | Highlight › Yellow in the results grid menu: a chip filled with that highlight's color. |
| `highlight-green` | Highlight › Green in the results grid menu: a chip filled with that highlight's color. |
| `highlight-blue` | Highlight › Blue in the results grid menu: a chip filled with that highlight's color. |
| `highlight-purple` | Highlight › Purple in the results grid menu: a chip filled with that highlight's color. |
| `highlight-red` | Highlight › Red in the results grid menu: a chip filled with that highlight's color. |

## Codicons (146)

From the codicon font bundled with Monaco ([reference](https://microsoft.github.io/vscode-codicons/dist/codicon.html)):

`add`, `archive`, `arrow-down`, `arrow-left`, `arrow-right`, `arrow-small-down`, `arrow-swap`, `arrow-up`, `beaker`, `bell`, `bell-slash`, `book`, `bookmark`, `case-sensitive`, `check`, `chevron-down`, `chevron-left`, `chevron-right`, `chevron-up`, `chrome-maximize`, `chrome-restore`, `circle-filled`, `circle-outline`, `circle-slash`, `circuit-board`, `clear-all`, `clippy`, `close`, `close-all`, `cloud`, `cloud-download`, `code`, `collapse-all`, `comment`, `copy`, `cursor`, `debug-disconnect`, `debug-pause`, `debug-restart`, `debug-stop`, `device-camera`, `discard`, `edit`, `ellipsis`, `error`, `expand-all`, `export`, `eye`, `eye-closed`, `file`, `file-code`, `filter`, `filter-filled`, `fold`, `folder`, `folder-library`, `folder-opened`, `git-commit`, `git-compare`, `go-to-file`, `graph`, `graph-line`, `history`, `info`, `insert`, `json`, `law`, `layers`, `layout`, `link`, `link-external`, `list-flat`, `list-ordered`, `list-tree`, `loading`, `lock`, `mail`, `map`, `milestone`, `move`, `multiple-windows`, `new-file`, `output`, `package`, `pass`, `person`, `play`, `play-circle`, `plug`, `project`, `pulse`, `record-keys`, `redo`, `references`, `pin`, `pinned`, `refresh`, `regex`, `remote`, `remove`, `replace`, `save`, `save-all`, `save-as`, `screen-full`, `search`, `settings-gear`, `split-horizontal`, `split-vertical`, `star-empty`, `star-full`, `stop-circle`, `symbol-color`, `symbol-constant`, `symbol-field`, `symbol-file`, `symbol-function`, `symbol-key`, `symbol-namespace`, `symbol-numeric`, `symbol-operator`, `symbol-parameter`, `symbol-ruler`, `symbol-snippet`, `symbol-structure`, `symbol-variable`, `sync`, `tag`, `target`, `tools`, `trash`, `triangle-right`, `type-hierarchy`, `unfold`, `unlock`, `verified`, `warning`, `watch`, `whitespace`, `whole-word`, `window`, `word-wrap`, `workspace-trusted`, `zap`, `zoom-in`, `zoom-out`.
