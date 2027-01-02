# Changelog

## [Unreleased]

### Changes to everyday use

- Getting Started links bring the named setting into view in Options. Gesture links open the Mouse view in Shortcuts.
- The BigQuery troubleshooting guide now links to **Environment › Network** for proxy settings.

- SSIS Studio asks to save unsaved scripts before Run or Validate, builds changed scripts and stops if a compiled script is missing. A Script Task can no longer appear successful just because its code was left out of the run.
- SSIS Studio preserves AND and OR precedence constraints when you save a package. Control Flow, package comparison and Local .NET now interpret those constraints the same way as SSIS.
- Changing Logical AND or OR on a precedence constraint updates every path into the same task in one undo step. New paths inherit that choice.
- Cancel and Execution Time-Out now stop T-SQL loops that run before the first result set, including in Multi-Server Query. If SQL Server does not confirm the stop, Varia warns you to check the session before retrying.
- Cancel and Execution Time-Out now wait for SQL Server to roll back a statement without discarding the query’s session, open transaction or earlier work. Varia reports slow rollbacks and offers **Close Connection** with a warning. You can close the query or quit while rollback continues.
- **Cross-Engine SELECT** now accepts read-only BigQuery pipe queries such as `FROM sales.orders |> SELECT id |> LIMIT 5`.
- **Read-Only** BigQuery tabs block writes through pipe operators before sending any statement in the script.
- **Cross-Engine SELECT** now allows BigQuery’s `|> CALL` for table functions. Standalone procedure calls remain blocked.
- Multi-Server Query and Cross-Engine Query now show **Completed with errors** on the server card and tab when a later batch succeeds after an error. The success count excludes that server.
- Windows SSIS runs show destination row counts under component names. Data Flow paths show confirmed totals from SSIS or a completed Data Viewer, including rows beyond its sample.
- Activity Monitor counts ongoing waits in Waiting Tasks and Resource Waits. A long block now appears while it is happening, without a spike when the sessions resume.
- Activity Monitor excludes background waits without a session and recognizes three more idle wait types.
- Waiting Tasks and Resource Waits count a task once even when several sessions block it.
- Recent Expensive Queries keeps its first list for a full refresh interval after opening or resuming.
- SSIS Expression Editor and Local .NET now preserve numeric scale, round integer casts, compare text using the package locale and flag strings that exceed their cast length.
- SSIS date and number casts now work in the Expression Editor and Local .NET. An out-of-range conversion in Derived Column follows the row’s error setting.
- Fixed SSIS expressions that could send a package or a Conditional Split row down the wrong branch in Local .NET. The preview and run now agree with SSIS on Double rounding, DateTime and number casts, spaces in TRIM, and comparisons involving Single values.
- Switching SSIS script tiers rechecks the code immediately. Tier B hides Tier A wrappers and disables **Sync Wrappers**.
- Script Component wrappers use SSDT names such as `Input0Buffer` for **Input 0**.
- Tier B build errors distinguish local scripts from linked scripts.
- Local .NET explains when an Execute Process Task needs the full path to an executable in an allowed folder.
- Local Windows shows **Skipped** for SSIS tasks that never started, including disabled tasks and untaken branches.
- If you delete an SSIS package, scripts you opened from it show **Package removed**. You can still save your edits.
- Document headers keep the end of long server names visible as space narrows. Hover over the title to check the connection and subtitle before acting.
- Query Server, Search Objects and page headings show the SQL Server login when connection names match. If the login also matches, they show the database.
- Search Objects keeps the same index count after restart, including names and columns still on disk.
- When SQL Server denies a dependency lookup, View Dependencies and Peek now identify the read that failed and the permissions to check.
- Object Explorer and Query Server distinguish BigQuery connections by billing limit, location or impersonated account. Hover over a connection to check its Maximum Bytes Billed setting.
- In narrow Object Explorer panes, server names and ports stay on the first line and logins appear below them. The footer keeps the server name readable too.
- Query Targets, Compare With, Disconnect, the status bar and disconnected pages distinguish logins. Table Designer shows the server and database above the grid.
- Cross-Engine targets, results and Job History tabs distinguish BigQuery connections with different billing limits.
- A Table Designer tab now shows the disconnected mark until its server reconnects.
- **Split Editor Down** and the shortcuts for moving focus between editor groups now work from Object Explorer and the SSIS package canvas.
- After a crash, **Recover Selected** restores later edits in the matching query tab and keeps its file link. You can undo the replacement in one step. AutoRecover skips identical copies.
- Recovered queries keep their connection when the target, server and database match. Otherwise, Connect offers the last server and database for review.
- AutoRecover skips unchanged Table Designer and SQL Server Agent drafts and puts newer edits in the restored tab.
- After a crash, restored files you saved reopen from disk and tabs you closed stay closed. A warning flags unsaved text based on an older file.
- Data Viewer opens Save for long Data Flow path names by shortening the suggested export file name. The path label stays intact.
- On Local .NET, Derived Column now keeps shortened text when you set truncation to **IgnoreFailure**, even when other errors stop the component.
- SSIS can load Data Flows saved with package connections, including those chosen in Script Component. Varia also saves the column and error metadata SSIS needs for OLE DB sources, Derived Column and OLE DB destinations.
- Renaming, promoting or demoting an SSIS connection manager now updates Data Flow references so SSIS can still load the affected packages.
- SSIS Studio now supplies the native metadata for Lookup, Conditional Split, Flat File Source and Destination, and Aggregate. A new Aggregate counts all rows until you configure another operation.
- SSIS can now load packages with **ADO.NET Source** or **ADO.NET Destination** added from the Data Flow Toolbox.
- SSIS can load SMTP connections created or edited in Varia. HTTP connections keep the URL and user name in separate fields in both project and package files.
- BigQuery connections show the exact saved **Maximum Bytes Billed** limit, including fractions of a MiB.
- SQL Server IntelliSense now suggests the right kind of procedure, view, function or trigger for `DROP`, `ALTER` and `CREATE OR ALTER`, and lists grantable objects after `ON` in permission statements.
- SQL Server IntelliSense lists unused `EXEC` parameters first, offers columns through synonyms with indexed targets, and suggests user-defined types after a schema name.
- SQL Server IntelliSense now suggests the right object kind in more statements, including `DROP TABLE IF EXISTS`, `CREATE INDEX … ON` and `NEXT VALUE FOR`.
- SQL Server column suggestions, hover, `EXEC` parameters and query hints now understand `database..object` when the schema is omitted.
- Words from comments and open queries no longer displace SQL or GoogleSQL suggestions that start with the same text.
- SQL Server suggests columns for indexes, keys, statistics, trigger code and `MERGE` insert lists. A table’s `WITH (` offers table hints.
- **Expand \*** and `EXEC` now follow indexed SQL Server synonyms. Unqualified procedure calls prefer `dbo` when several schemas match.
- Built-in SQL Server functions that return a table now appear after `FROM`, `JOIN` and `APPLY` and stay out of scalar expressions.
- When a database action closes a SQL Server session, the query tab clears its session number and transaction indicator and explains the closure in Messages.
- Restore Database now checks for closed query sessions after **Close existing connections**, even if the restore fails or stops.
- A quiet **TXN (?)** indicator lets you check a SQL Server transaction when your login cannot read its status automatically.
- BigQuery’s **TXN (?)** menu now offers **End Session** if BigQuery refuses to commit or roll back because the transaction already ended.
- Recent Deadlocks now shows events for names containing `&` or `<`. If a report still cannot be read, you can inspect its XML.
- Log File Viewer keeps reading SQL Server and Agent logs when a filter finds no matches. An empty archive no longer hides entries from other logs.
- Log File Viewer shows **Filtering…** while it waits for SQL Server or Agent log entries that match a changed filter.
- Deadlock graphs show the execution context ID (ECID) on cards and chips when parallel workers share a session ID.
- Results honor SQL Server `_BIN2` when sorting, filtering and comparing text. Filters and comparisons distinguish values that differ by a soft hyphen or a zero-width space.
- Binary sorts in Results and Column Profile use UTF-16 units for Unicode `_BIN2` text and the column’s code page for `varchar` under `_BIN` or `_BIN2`. Shorter values compare as if padded with spaces.
- Results distinguish `m2` from `m²` in `SQL_Latin1_General_CP1_CI_AS` varchar columns. On Windows, other ordinary SQL Server text uses Windows collation rules in sorting, selected-value filters, Compare and Column Profile. Compare explains when equality can differ and how to use **Exact text**.
- The selected result’s row and column counts stay beside its view tabs when both rows of tabs share a line.
- Search Objects checks the database and repeats your search when another connection with the same SQL Server login updates the saved index. Columns, indexes and statistics no longer disappear from the older connection’s results.
- Connect points to **Server Name** before loading databases, testing, saving or connecting when a SQL Server name is missing.
- SSIS Studio opens **Properties** on the right with your first solution or package, even if you restarted from the Start Page. It respects your saved layout.
- SSIS Studio keeps other packages' connections out of the Properties list. Overview shows which package owns each connection.
- With SSIS packages side by side, switching tabs now updates **Properties** to the active package's selection unless you pinned the pane.
- Renaming a database in Object Explorer keeps Table Designer and Table Properties edits attached to the new name and updates the database filter in Search Objects.
- SSIS Studio now uses the SQL Server password you entered for a connection or saved in an encrypted project when you run or validate a package.
- SSIS Studio now builds scripts for the selected package and the packages it calls. An unrelated script error no longer blocks **Run** or **Validate**.
- When a script fails to compile before **Run** or **Validate**, **Output** and **Problems** show the compiler errors with links to the reported source lines.
- In SSIS Studio, **Find All References** highlights the variable name and leaves unrelated task text unmarked.
- SSIS can load packages after you add an **Object** variable. Saving other variables preserves existing serialized objects.
- **Find in Solution** finds variables in Execute SQL Task parameter and result bindings. **Problems** identifies bindings that refer to a missing variable.
- Connect now identifies an invalid BigQuery project ID in the footer and button hints before asking for a missing credential.
- When a failed BigQuery statement leaves a transaction in doubt, **TXN (?)** stays visible in both bars. Commit and Roll Back remain available from the indicator and command palette.
- BigQuery tabs now warn about idle transactions even when **TXN (?)** means the transaction may still be open.
- A new BigQuery transaction starts with a fresh age and idle warning interval after an uncertain one.
- **Edit Script…** and **F7** on a Script Task or Script Component now open its C# editor tab. If the script is already open, they bring its tab forward.
- Script Tasks and Script Components show completion suggestions and hover details when their source is in a subfolder.
- In SSIS Studio, **New Connection Manager** now selects the active package in the project when you choose **Package** scope and shows its name beside the scope.
- Tier A scripts use .NET Framework 4.7.2 references in the editor. Build Script includes Windows Forms, System.Configuration and other common VSTA framework references.
- Entering or clearing a SQL Server login keeps the Connect form in place. The standard sign-in fields fit at the default window size, and larger text can still scroll.
- **Reconnect** puts the cursor in Password when the server and login are filled in and you only need to enter the password.
- When **Reconnect All** is unavailable because servers need you to sign in, the command palette names those servers and explains how to reconnect.
- **Keep tabs** uses **Tab Size** for indentation. Options disables **Indent Size** until you select **Insert spaces** and remembers your last value.
- If settings.json becomes invalid while Varia is open, saving keeps your previous settings, preserves the damaged file and shows a warning.
- Options explains how to retry a save when settings.json is read-only, another program holds it open or the disk is full.
- Options opens with its action buttons in reach even from a query window at the edge of a display. Dialog windows fit inside the usable area when opened or restored.
- **Document Word Suggestions** now includes words from the current query or other open queries in the same language alongside T-SQL and GoogleSQL IntelliSense.
- Closing the main window now asks before discarding unsaved changes in **Options**. **Keep Editing** cancels the close and keeps your changes.
- **Reload Window** now asks before discarding changes in Options. Choose **Keep Editing** to cancel the reload.
- **SQL Formatting** prevents circular profile inheritance. Choosing an invalid base keeps the previous selection and leaves the workbench open.
- Options flags a conflict in both **Text Editor › General** and **Shortcuts › Mouse** when **Add a Cursor With** and **Open Definition in Peek Tab** use the same click. Choose different modifiers before saving.
- **Custom Rules by Environment Tag** now accepts mixed-case categories and the `productionLike` and `destructiveOnly` presets. Options flags an invalid rule, and a malformed saved rule leaves the tag’s usual query confirmations in place.
- Options flags repeated environment tags, including aliases such as **Production** and **Prod**. A duplicate in saved rules leaves the usual confirmations for that tag in place.
- The **Fonts and Colors** and **Monaco Advanced** previews now use the query editor’s ligature setting and operator colors.
- Changing **Auto-indent** now affects the next press of Enter in an open query without switching tabs.
- Find in Solution keeps same-named SSIS packages in separate groups and shows which solution owns each group when several solutions are open.
- **Duplicate** gives a package its own local Script Task and Script Component files and project names. Deliberate Solution Library links stay shared.
- SSIS Studio asks to save the selected project’s unsaved changes before building, exporting, comparing or deploying it. Git Diff identifies when it reads saved files, and Deploy rebuilds after edits.
- In SSIS Studio, the migration preview points to **Restricted Mode** on the status bar. Solution Explorer shows the warning button even when only one untrusted solution is open.
- Find in Solution clears old matches when you open or close an SSIS solution. It keeps the search text so you can press Enter to search again.
- In SSIS Studio, console output from an Execute Process Task no longer interrupts a Windows run. Failed launches clear the old result. If the Windows host stops repeatedly, use **Restart Windows Host** on the Run Bar.
- Job Properties follows a rename, enable or disable in Object Explorer. If you have unsaved edits, you can compare them with the updated job before saving.
- Job Properties follows changes in Job Activity Monitor, including Enable, Disable and Change Category. Unsaved edits are kept for comparison.
- When a restored job draft differs from the server, the comparison now explains that Varia kept your edits from the last session. Only a refused save says “Not saved”.
- On **Local Windows**, Execute Process progress no longer shows a row count. Data Flow row counts remain available in Build & Execution Output.
- On **Local Windows**, a task or container forced to Failure now shows **Failed** in SSIS Studio even when the package succeeds.
- **Local .NET** runs Tier A Script Tasks that call `Dts.Events.FireInformation`, `FireWarning` or `FireError`. Varia’s generated startup code no longer triggers a reflection warning.
- The Variables pane saves user variables in SSIS packages with event handlers. Turn on **System:: vars** to see and change each handler's **Propagate** value as True or False.
- Wide SQL Server execution plans open at the root with operator names visible. If you zoom out until names disappear, choosing an operator from the outline, search or ranking zooms in on it.
- SQL Server plans that fit at 45% zoom or above open in full. **Fit Statement** shows the whole statement at any zoom.
- **Compare Plans** opens wide plans at their root operators so the operator names are visible.
- Statement warnings appear in the plan header and statement list. The graph and outline mark the root operator, and **Warnings only** includes it.
- Live Query Statistics opens a single wide statement with its operator names visible while the query runs.
- SQL Server **Statement properties** shows the query's CPU time, elapsed time and waits when the actual plan includes them.
- Local .NET now runs Derived Column and Conditional Split expressions with bracketed function names and plain column names from Visual Studio.
- New Query uses the dataset selected in Object Explorer, including when you select a table, if it belongs to the BigQuery billing project.
- SQL Server query hints now show the decimal precision and scale of `ABS`, `CASE`, `COALESCE`, addition and subtraction more accurately. Inserting a matching decimal value no longer triggers a false **Precision risk** warning.
- Environment Matrix excludes unavailable targets from generated scripts and Apply. Open **Unavailable** to remove an entry. When a target returns, select it again to start with current values.
- **Query Hints** shows timing and row counts again after you fix a read-only SQL Server SELECT that raised an error. **Format Selection** explains when you need to select a complete statement.
- SQL Server query hints continue after `UPDATE`, `DELETE` and `MERGE` without tracing changed temporary data back to its original values.
- After-run hints can return in the same tab after you fix a mistyped SQL Server `SELECT` list or a missing column after a simple `DECLARE`.
- SQL Server error checking follows `SET QUOTED_IDENTIFIER` across batches, recognizes tables inside `CREATE SCHEMA` and stops relying on temporary columns after dynamic SQL.
- SQL Server schema and object diagnostics now explain that a missing name may reflect the login’s permissions.
- SSIS Studio saves Foreach File, ADO and Nodelist settings in the format SSIS expects. To repair a loop saved by an earlier version, open it, choose **Apply Changes** and save the package.
- SSIS Studio now reads and saves the transaction isolation level that SSIS uses for tasks and containers.
- Editing a Foreach variable mapping keeps Data Lake Storage Gen2 and other custom enumerators intact.
- When SSIS packages are side by side, each Run Bar shows the target and portability results for its own solution.
- **Find in Live Data Viewer** stays disabled in the Command Palette until a viewer grid is open.
- Returning to the main window after moving or restoring a query window lets you type in the visible query again. In SSIS Studio, focus follows you from the Start Page to Overview and into the package canvas.
- Environment Matrix now uses each server’s parameter sensitivity when creating an SSISDB variable. Masked values stay hidden, and Apply warns when a replacement will be public.
- In SSIS **Compare With**, typing a number and pressing Enter selects that execution ID, even when a different run’s date or duration contains the number.
- SSIS task times under a minute show tenths of a second. Tasks shorter than a tenth show milliseconds.
- After scrolling an SSIS run page, moving the pointer over the same bar brings its run card back.
- **Execute Package** shows the design default for optional environment-bound parameters when you leave the environment unselected.
- In SSISDB **Add Variable**, turning **Sensitive** on and off keeps an unchanged Boolean choice. After editing the masked value, choose **True** or **False** again before creating a public variable.
- SSIS Studio now saves **Encrypt Connection (TLS)** and **Trust Server Certificate** with the names SQL Server’s OLE DB driver reads. Reopen and save older OLE DB connection managers to apply their settings.
- SSIS Studio names the connections that would lose saved passwords and asks before saving. When you enable project password encryption, you can include connection passwords entered this session.
- SSIS Studio now gives the same warning before any package edit would remove connection passwords, even if you only change a task’s description.
- Data Viewer exports keep the selected rows in display order when the shared sample buffer fills. A warning reports how many rows the export left out.
- In SSIS Studio, the Command Palette explains when a package must be open. Execute and Stop follow the active package and whether it is running.
- In SSIS Studio, search the Command Palette for **tab** to find commands for switching and moving tabs. Their hints now refer to tabs too.
- **Copy as INSERT INTO** now writes BigQuery JSON, arrays, structs, intervals, geography and ranges with their types. If a nested value cannot be copied safely, Varia names the column.
- **Copy as INSERT INTO** and **Copy as SQL IN** keep the day and month in the right order for SQL Server `datetime` and `smalldatetime`, even on a day-first connection.
- BigQuery **Copy as INSERT INTO** and **Copy as SQL IN** now include the type of whole NUMERIC and BIGNUMERIC values outside the INT64 range.
- BigQuery **Copy as INSERT INTO** now accepts arrays and structs with length, precision or scale on their fields.
- **Copy as INSERT INTO** warns when SQL Server `sql_variant` values lose their original types.
- SSIS Studio now asks before closing a solution while a package is starting. Stopping it prevents a delayed launch from running after close or leaving a package stuck at **Starting**.
- The SSIS script editor uses the same SSIS references as **Build Script** for Tier A tasks and components. With the matching references installed, valid starter scripts and generated wrappers open without false errors and `Dts.` offers completions.
- **Build Script** can use another installed SSIS version for a local Tier A build. **Build Output** identifies that version or names the missing installation. The project and deployment targets stay unchanged.
- Local .NET runs Tier B Script Components even without a connected output. The portability badge now identifies Tier A Script Components as requiring Windows SSIS.
- Selecting an SSISDB Operations tile clears the **Kind** filter so deployments, validations and executions can all appear in the list.
- SSIS Studio saves Script Components with their native version. Tier B components build against the SSIS connection interface. Local Windows and Hybrid Split can run a default Tier B task or component without a separate worker installation.
- The SSISDB task timeline shows elapsed time in **This run** when the catalog recorded start and end events without task statistics.
- SQL Server scripts reopened from **Query History** start in the original database. If SQL Server reports a different final database, the details show it too.
- In **Query History**, press Enter or double-click an entry to open it in a new tab. Press Delete to remove it from history.
- **Query History** checks the original connection and account before reopening SQL. Connections with the same display name can no longer redirect a query to a different server.
- SQL Server error checking no longer flags names changed earlier in a migration by `sp_rename`, `ALTER SCHEMA … TRANSFER` or dynamic SQL.
- Connecting to a server or refreshing Object Explorer no longer tries to sign in to a missing or inaccessible SSISDB for background status updates.
- After a restart, entering an unsaved SQL login password in **Connect** reconnects the matching server in Object Explorer and its query tabs without adding a second server.
- SQL Server **Connect** also finds restored query tabs after **Disconnect and Keep Tabs**, a change in server name capitalization, a password saved later or duplicate server entries.
- **Environment Matrix** removes a queued Create if another session created the variable. If your own Create succeeds and Bind fails, you can retry just the Bind even when you applied immediately after typing. Edits made while another server responds stay queued for review.
- **Add Variable** and **Edit Value** require a fresh sensitive value after you leave the tab. To save a blank String, select **Use an empty string**.
- Query Store plots plan samples at the start of each interval. A single interval shows its observed duration, multi-day charts include dates, and the tooltip gives the full interval.
- **Clone Environment** opens for sensitive variables named `constructor` or `toString`. If the environment editor stops, you can retry in that tab without reloading the workbench.
- When **New Query** takes its target from Object Explorer, an unavailable selection opens a disconnected tab even if another server is connected.
- **Dual-Dialect Split** keeps the query in File view when a switch would lose leading comments or change the file layout. The unsaved marker and Undo history stay intact.
- **BigQuery BYTES parameters** accept hex copied from the grid, such as `0xDEADBE`. The field shows the byte count and encoding. Add `base64:` to read the same text as Base64.
- Cross-Engine queries clear the notice about a failed switch to Split or File view as soon as you edit the query.
- **SQL Formatting** keeps both changes when you edit two rules in quick succession. Per-keyword overrides accept mixed case such as `in=Upper`, and the feedback strip names any entries it skipped.
- **Run Selection** keeps the original selection when you switch tabs during Connect. Editing the query or changing its target while connecting cancels the run.

- Buttons, menu commands and field labels use consistent capitalization across the workbench, including Connect, SQL Server Agent and SSIS Studio. Checkboxes and notices use sentence case.
- **Connect** keeps the list steady as it fills, shows more of each server name and makes room for SQL Server Authentication. A progress icon marks an ongoing sign-in or test. Password actions stay in place, invalid values have an error icon and failure details sit below the message.
- **Connection colors** mark a custom selection with a check in Connect and in SSIS Studio’s Solution Color & Alias dialog.
- In **Connect**, Favorites counts starred connections in folders and shows where to find them, even when the folders are collapsed.
- In the OLE DB Destination editor, **Auto-Map by Name** skips inputs without a matching saved destination column, reports the count and stays disabled when you change the target in the open data flow.
- The SSIS Lookup editor shows the saved **No-Match Behavior**. Applying changes keeps this setting on **Lookup Match Output** so SSIS can load the package.
- **Refresh Metadata** asks you to save a new Data Flow or component before it reads the package. The form closes if you switch tasks or delete the selected component.
- **Refresh Metadata** can find package and project connections by their SSIS reference paths as well as their IDs.
- Refreshing an OLE DB Destination updates the input’s external columns without adding an output or breaking existing mappings.
- Refreshing a Data Flow source keeps the query and other edits you applied before saving the package.
- Repeat **Local Windows** runs in SSIS Studio can reuse the Windows host and its installed component list for script-free packages, even when the project targets an SSIS version that isn’t installed.
- After you edit a Script Task or Script Component, **Save and Run** on Local Windows now runs the current build and reports its result. This also applies when **Auto** selects Local Windows.
- Changes a script makes to the Windows host’s environment, working directory, culture or web request settings no longer carry over to the next package run.
- SSIS Studio remembers the execution target for each solution. If that runtime is unavailable when you reopen the solution, the target returns to **Auto**.
- Reopened SSIS script tabs show their current task or component name and restore the settings, promotion and wrapper actions when the same script is still attached.
- **Closing a running package tab** in SSIS Studio now asks whether to stop the package, keep it running or cancel. You can see which packages are running and stop them from Solution Explorer, even with their tabs closed.
- Local .NET follows a Conditional Split output’s error setting when its condition evaluates to NULL.
- Local .NET can write numeric values to SQL Server float and real columns through OLE DB Destination Fast Load.
- Local .NET now uses the SQL Server destination type when writing OLE DB values, including true bits, floating-point midpoints, currency and timestamps. It distinguishes saved column IDs that differ only by case, stops on ambiguous mappings and names the column for unsupported conversions.
- **Close All But This stays in its editor group:** With the editor split, it closed the tabs of every group and of separate query windows. It now closes only the tabs beside the one you clicked, as Close to the Right does. Close All still closes everything.

### Fixes

- **Typing after a query tab click** goes to that query, even when it was already selected. Backspace and Delete edit the text. To rename with the mouse, double-click the tab or use its menu. F2 still renames a tab reached with the keyboard.
- After you use another query tab’s right-click menu or cancel its prompt, typing returns to the visible query. Backspace edits the text instead of closing the other tab.
- **Renamed query tabs** show the full custom name in the tooltip above the file path or the original tab name.
- Switching between SQL and SSIS during a tab drag closes the docking guides. Releasing the mouse leaves the original group intact.
- **Clear all snapshots removed pinned plans without asking:** In Plan History it now asks first when a plan is pinned. The keyboard focus stays in the toolbar afterwards.
- **Reopened queries** return to the caret and scroll position you left in each tab, including both panes of a split Cross-Engine query.
- **TXN** opens Messages if inspecting, committing or rolling back a transaction reveals a lost SQL Server or BigQuery session.
- **Sensitive values shown in the Environment Matrix:** SSIS Studio showed the plain value of an environment variable when the parameter was sensitive only on the server, and the filter could find one that the matrix had masked. The value is now masked, there and in the preview in `Project.params`, when the variable, the local parameter or the deployed parameter is sensitive.
- **Plain parameters showing a sensitive parameter's value:** In Execute Package, a parameter bound to the same environment variable as a sensitive one showed the variable's value. The value is now masked for both.
- **Queued changes in the Environment Matrix** follow the matrix when it reloads. A change that no longer does what you queued leaves the queue instead of writing an outdated value.
- **Select Syncable** in Environment Matrix uses deployed connection manager defaults and skips cells without values. Shared variables are created once, Apply names the packages, and generated scripts omit bindings when the variable cannot be created.
- **SSIS Studio** keeps your solutions, pinned tabs and split editor groups if you close or reload Varia while they are reopening.
- Closing Varia with Options or About open no longer interrupts shutdown with a JavaScript error box.
- Closing the Options window while typing in a field no longer logs a focus error.
- Activity Monitor puts the highest wait time per second first in **Resource Waits** and the highest total MB per second first in **Data File I/O**.
- The execution plan viewer no longer shows a shortening notice just because two columns have different names.
- **Plan comparison toggles that did not look pressed:** Differences and Pairing list now look pressed while they are on, and Compare selected plans is the filled button.
- **Plan comparison** prompts you to choose two plans, skips zero counts and labels saved files by name and revision. The bars beside changed operators stay the same width in both lists, even when selected.
- **Refresh dropping an AUTO_CLOSE database from Search Objects:** If the database was just being opened by another session, Refresh could leave it out of the index without saying so. It is now indexed.
- **Match count cut off in the plan outline:** It now reads "20 matches", or "20 ranked" when the operators are ranked.
- **Empty plan outline when a filter matched nothing:** It now says that no operators match and has Clear filters. So does the Sessions list in Activity Monitor.
- **Long names in Missing indexes needing a scroll bar:** They now wrap.
- **Repeated and empty rows in a plan's properties:** Each value of a thread is listed once, and an operator without an object has no Object row. An empty section says None when the plan has nothing for it, and says so when the plan did not record it or was too large to keep it.
- **Query Store's Script drawer hiding the plan:** The drawer now opens as high as its script, and the plan keeps its height and zoom, also when you go to another tab and back.
- **Query History and Query Store headers:** Query History groups its counts and actions in the same header as other documents. Query Store shows the server, database and title on the filter row, leaving the same room for plans.
- **Query Store's search box out of view:** The search box of Tracked Queries and its Find button are now above the list, and choosing a view no longer moves the View list.
- **Activity Monitor moving when the first sample arrived:** The tiles now have their full height from the start, and the charts have their time labels.
- **Pause not changing its name:** While Activity Monitor is paused, the button now reads Resume.
- **Activity Monitor** keeps chart tooltips clear of the controls, lines up plan actions across panes and shows the one-minute refresh interval consistently. Kill Process and Stop Job have distinct icons. The Log File Viewer has shorter filter hints and a consistent font in its footer.
- **Recent Deadlocks** gives the graph more room by showing event details once. Process and resource cards match in Light, and the victim badge no longer makes one chip taller than its neighbors.
- **Tiles going blank after Resume:** Tiles that show a rate now keep their last figures, dimmed, until the next one arrives. An old figure never marks a tile as past its threshold.
- **Activity Monitor moving when its server disconnected:** The server line now stays, with the message and Reconnect at its end, and nothing below it moves.
- **Different controls for the same choice in Activity Monitor:** The views of Sessions and the rankings of Recent Expensive Queries now look and work like the choices in the other panes.
- In Object Explorer, Rename and Delete work with control of the schema alone. Delete Object warns if it cannot list schema-bound dependents.
- Renaming a database in Object Explorer now keeps filters and expanded folders, and updates Query Store and Compare With. Renaming a table keeps unsaved changes in Table Properties so you can apply them under the new name.
- When you script a table, **Script primary keys** and **Script unique keys** now work independently of **Script indexes**.
- **Buffer Pool page cut off:** Its text is now one short line that fits the pane.
- **Resource names cut off in the deadlock Lock Matrix:** Long names now wrap.
- **Uneven bars in the Log File Viewer:** The bar above the logs and the one above the entries now have the same height.
- SSIS Studio now shows the **Execute Process Task** name and icon for tasks saved by SSIS 17 and opens their task properties.
- **Controls of different heights:** The Pivot panel, the column filter, the plan outline and the Script button of dialogs now have controls of the standard height.
- The active query tab now has a 2 px underline by default, with space above it for the environment tag and session ID. Varia keeps your saved thickness.
- **Empty check boxes and radio buttons** now match the fill and border of nearby text fields. In Dark, a gray box could look disabled.
- **Varia freezing when Object Explorer moves to its own window:** With thousands of objects loaded in the tree, Move into New Window stopped every Varia window for 10 seconds or more. The window now opens at once, however many objects are loaded.
- **Pinned** shows one pin icon and the object count on the right. **Pin Object** and **Unpin Object** still appear when you search the command palette for “Server Favorites”.
- Object Explorer keeps its connection count when you return from SSIS Studio and explains which servers Reconnect All skips. Search filters and the Jobs menu use consistent labels. BigQuery Properties and Search Objects both offer **Show CREATE Statement** before a billed read.
- The Search options popover now has the same rounded corners as other popovers. Changed settings stand out in Properties, dialog facts have visible separators, and Peek has an even focus ring. Editing a Table Designer cell keeps the text in place with one focus ring.
- GoogleSQL completion includes script variables, temporary functions and aliases in pipe queries and **ORDER BY**. After `|>` it offers pipe operators.
- GoogleSQL completion follows projections, renames and aliases in pipes, including inside a common table expression. It stops suggesting input columns after a table function and suggests a `FOR` loop’s record within the loop.
- SQL Server and BigQuery **Peek** tabs put the shortcut before the name and the item count after it, as in `[4] Columns 13`.
- **Visible rows counted as hidden in a comparison:** With Changes only, rows that differ only by collation stay in view but were counted as hidden.
- **Messages opening at the top after a run with errors:** The Messages tab now shows the first error the first time you open it after the run. After that it keeps your place.
- **The error mark missing in a narrow output pane:** The Messages tab lost its error mark when the output was narrower than 800 pixels. It now shows a red dot.
- **BigQuery popovers:** Session and Parameters share a plain frame. Colored borders and glows draw attention to warnings and errors.
- **Re-run of an expired BigQuery result looking like an error:** Its progress was red, and it said that the query was running while Varia was still estimating it or asking about the cost. The strip now says that the query is being estimated until it runs, in the normal colour. The toolbar says Executing while the query runs, without the numbers of the run before.
- In SSIS Studio, Save Results As and the two white space commands require a grid. They no longer act on a hidden query.
- Go to Query, Next Query, Previous Query and Quick Open from a separate query window now show SQL Workbench when you choose a query in the main window.
- **Keyboard focus lost in the results search:** Choosing Cells, Columns or Both took the focus out of the search box.
- **No position when searching column names:** The count now says which match you are at, such as "2 of 5".
- **Columns fading when a search finds nothing:** They now stay as they are.
- Short columns such as **id** start wide enough for the sort and filter buttons. You can still narrow them and use the header menu.
- **NULL left out of the counts in a column's filter:** The line under the values now counts NULL as Tick all and Untick all do.
- Empty results say **No rows**. When filters hide every row, **Clear Filters** brings the rows back. The grid disables both highlight removal commands when there are no highlights to clear.
- In a column filter, **Between** places the lowest and highest values side by side. The lists match the search box height and the resize grip sits inside the corner. Hovering highlights the whole result tab, and the overflow button disappears as soon as the tabs fit.
- **Hide Column** and **Show All Columns** have distinct icons. The Messages strip opens on a whole line when it scrolls to an error.
- **Results as Tabs** keeps the grid in place when you add or remove filters. In short panes, the number beside Results opens the list when the tabs fold away. Below 730 px the output toolbar uses two rows, both beside and below the editor.
- **Column names cut off by the sort arrow in live grids:** Narrow columns in Activity Monitor and similar pages now have room for it.
- **Columns jumping when a grid first opens:** The columns are now at their final widths when the first rows appear, also when Query Store changes its view.
- Grid text that does not fit ends in an ellipsis. Widening the column reveals more text, and Copy still uses the stored value.
- **The close button of a result cut off in a narrow pane:** The selected result's tab is now shown whole, and the button beside it counts only the other results.
- **Empty space beside the Client Statistics table:** The Definition column now fills it.
- **Keyboard focus lost when a sort or filter finishes:** With the focus on its progress button, F5 did nothing afterwards. The focus now goes to the grid.
- **The Messages line disappearing on every run:** Under the results, it now stays in place while the query runs again.
- **Renaming or pinning a tab moved the keyboard out of the query:** Running View: Rename Tab… from the command palette now returns the caret to the editor (or wherever focus was) after Enter or Escape, while F2 and double-clicking a tab still return to the tab. Clicking the pin button on a tab also leaves the caret in the editor.
- **Title bar controls cut off when zoomed in:** The title bar now grows with the zoom, so the menus, the workspace switcher and the search box are no longer cut off.
- **Dialog and pop-out windows flashing blank or without icons:** Connect, Options and pop-out windows now appear with their content and icons already drawn.
- **Object Explorer moving as you type:** Shorter search results keep the space above the tree, even when no objects match. Clear the search or drag the divider to reclaim the space.
- **Object Explorer marking another window's server:** With a query open in its own window, Object Explorer's active-query server mark now follows the query shown in the main window, matching the main status bar.
- **New queries getting the same name as a recovered query:** Recovering an unsaved `SQLQueryN.sql` tab now advances the new-query counter past it, and recovering `SQLQuery1.sql` beside the untouched start tab no longer leaves two tabs with the same name.
- **Document tabs shrinking in a wider window:** Tabs that fit in one row now share its width, up to 252 px each, and never get narrower as the window widens. After you close a tab, the others keep their width and the strip does not scroll away while the pointer stays over it, so the next tab's Close button is where you just clicked.
- **The keyboard on a document tab out of view:** Tab or Shift+Tab back to the document tabs now scrolls the focused tab into view. Closing a tab's menu with Escape leaves the tabs where you scrolled them.
- **Panels showing their title twice when tabbed or popped out:** Object Explorer, Solution Explorer, Properties and Variables no longer repeat their title in the header when their tab shows it: in a window of their own, with Panel Tabs on, or tabbed with another panel.
- **Cell Preview scrolling back to the top:** Going to Messages or another query tab and back now keeps your place in the value. A large value returns to it once it has loaded, unless you have scrolled in the meantime.
- **Column Profile scrolling back to the top:** Going to Messages or another query tab and back now keeps your place in the list of columns.
- **Word Wrap doing nothing on very long values in Cell Preview:** Values over 65,536 characters without an early line break cannot wrap. Word Wrap is now off for them, its tooltip says why, and your setting stays for the next cell.
- **Uneven controls in the Cell Preview toolbar:** The syntax language list and Copy Raw are now as tall as the buttons beside them.
- **Resume Recording looking switched on in Query History:** The button was highlighted while recording was paused. It now looks like any other button, and a Paused label marks the state.
- **Different clocks in Query History:** The list and the preview now both use the 24-hour clock.
- **Keyboard focus lost in Query History:** Reset, and Resume Recording in the empty list, now put focus in the filter box.
- **Filters and search** use shorter prompts. Options and SSIS Studio show counts beside filter labels. Query History and Monaco Advanced mark selected filters with a check.
- **SQL Server Agent** lines up text in drop-down lists with the text boxes beside them in job properties and schedules.
- **Keyboard focus lost when comparing plans in Plan History:** Compare plans now puts focus in the first plan list, and Close comparison puts it back on Compare plans.
- **Query History's SQL narrower than its list:** In a small window the SQL preview now gets more room than the list.
- **Find covering a match on the first line of a query:** The text now moves down when the current match is behind the Find box, and moves back when Find closes.
- **Hover cards covering the query bar:** A card for one of the first lines of a query now opens below the line.
- Read-Only messages now name statements in SQL words, such as **CREATE TABLE** and **DISABLE TRIGGER**.
- Read-Only now names the SQL operation when it blocks changes such as **ALTER TABLE DROP COLUMN**. A query on one server no longer refers to Cross-Engine.
- The query status bar now shows **End Time** in the same 24-hour format as the results header.
- **Plan, Client Statistics and Read-Only showing "on" in different ways:** The three buttons on the query bar now look the same when they are on.
- **Query bar buttons moving when a server connects:** The server and database boxes were as wide as the longest connected name. They now fit what the query itself uses.
- **Execute off without saying which server is disconnected:** With several targets, its tooltip now names the disconnected ones.
- **Disconnected servers listed under Connected SQL Servers:** The headings in the target picker now say SQL Servers and BigQuery Projects.
- Narrow Object Explorer and Connect lists keep the last characters of long server names visible. The disconnected badge leaves space before the name, and pinned server headers keep their folder indentation.
- Foreign keys and their columns use an outline key with an arrow. SQL Server Agent proxy folders now match the folders beside them.
- **Run button moving in the multi-server Execute dialog:** It now stays in place when you switch between Coordinated Transaction and Fire and Forget.
- In **Coordinated Transaction**, a SQL Server batch that rolls back automatically after you cancel now shows **Canceled**. A target that rolls back because another server failed shows **Rolled back**.
- **"No rollback" missing from Sequential rollout:** The label in the multi-server Execute dialog now says it.
- **Internal codes in multi-server errors:** The card of a failed server now shows only the server's message.
- **Server names cut on Cross-Engine targets:** A server name now shows whole before any database gets room, and a database that could not be read is left out. The tooltip has both, and screen readers still read the database.
- **Little room for Cross-Engine targets in a narrow pane:** Add / Change is now an icon button when the row is tight.
- **Files with the same name in Go to Query:** Open files that share a name now show the folder that tells them apart.
- **Long folder paths in Open Recent File:** Paths are now shortened, and you can still search for every folder in them.
- **No environment in server pickers:** Change Connection, Disconnect, Set Connection Environment, Activity Monitor, SQL Server Agent and Search Objects now show each server's environment, and you can filter by it.
- **Getting Started titles cut off in the navigation:** Long titles now wrap.
- **Main window commands acting on a separate query window:** Returning from a query window to the main window (for example by clicking Object Explorer) now makes the main window's shown document active on the first pointer press or key outside dialogs, and the Standard toolbar's Save dot follows the main window's shown query.
- **Query Editor panels and windows** keep the panel menu in place when the first query opens or the last closes. After you close both panels, buttons reopen Query Editor or Object Explorer. Switching themes in a separate query window keeps SQL colors on the first screen of a script.
- **SQL Server Agent steps and history** – Type choices stay full height when they wrap, and the success and failure icons line up with the first line of each target in Flow. A schedule name in run details can wrap without a leading separator.
- **Start, Stop and Restart SQL Server Agent** use a smaller confirmation dialog. The buttons stay in place as the steps and any error appear.
- **SQL Server Agent feedback** – Agent Overview shows its refresh interval beside the service state. Job Activity Monitor keeps the Suspend and Restore results clear of notifications. Create several offers a retry only for unfinished jobs, Script explains which fields need attention, and restored drafts say whether the object already exists.
- **Plans of several statements opening too small to read:** In a pane too short for the whole batch, a plan now opens on the selected statement at a size where its operators have names. A plan comparison opens on the selected pair in both plans. It shows the whole batch again when you make the pane larger. Fit batch still shows the whole batch at any size.
- **Panels missing after restart.** Moving a panel back to a hidden workspace now keeps it docked there, even if you quit before switching back.
- **Menus and window layouts.** The editor menu opened with Shift+F10 shows every command when the window has room. High contrast distinguishes the open menu and unavailable shortcuts. The Window layouts dialog now uses the menu's wording.
- **Status bar and results.** The status bar counts multiple cursors and hides text controls on plan and deadlock graphs. Update messages, insert mode, disconnecting and result tab selection move fewer neighbouring controls. Dividers, panel headings and footers line up more closely.
- **Notifications.** Changing Query History recording replaces the previous notice. A successful backend restart shows a warning and lists only actual losses. The bell's hover area fits its icon and the count of waiting notifications has a border.
- **SSIS Studio dialogs** now use the same footer spacing, background and button height as SQL Workbench. Discard prompts still highlight the warning and focus Keep Editing.
- **Plan differences with no operator selected:** The Differences pane showed a table of unavailable values. It now asks you to select an operator, and the statement's table is still below.
- **SSIS Variables** keeps its title and count in narrow docks and beside Overview. Hover over a shortened package name to see it in full.
- **SSIS package designer** aligns the Event Handlers bar with the toolbox and keeps Save next to its icon. The Data Flow toolbar drops an unused divider, Column Lineage counts components, and script editor labels line up with Execution Tier.
- **SSIS environment variables** – Double-click a variable or press Enter to edit its value. The row menu also offers property edits and deletion. Column headings and variable actions stay visible while you scroll. Clone and delete the environment beside Refresh in the page header.
- **SSIS Catalog keyboard focus and layout** – After removing a property override or clearing a run comparison, you can continue from the next control. Shorter progress labels and more compact execution counts leave more room for the list in split tabs.
- **The change column out of view when comparing plans:** Long names and values pushed Delta / change past the right edge of the differences tables. The columns before it now start narrower, so it is in view when the table opens.
- **Unsaved changes in open SSIS editors lost on close:** Closing a package, closing its solution or quitting Varia dropped what was typed in an open task, precedence constraint or Data Flow component editor. Each now asks first: Save applies the changes to the package, Don't Save discards them, and Cancel brings the editor window forward. The same question comes before the package is validated, run, renamed or moved to another window, before its script is opened, promoted or detached, and before another task takes the editor's place. An editor you type in while **Apply & Edit Script…** is still opening its script stays open. So does the editor of a component whose Data Flow Task you delete.
- **Unsaved package changes lost on Rename:** Renaming an open package in Solution Explorer closed it and dropped its unsaved changes. It now asks about them first, and Cancel leaves the package and its name as they were.
- **SSIS Studio** keeps the Favorite and color controls in place as you use them. Output and Problems use the same filter controls, and Data Viewers show the buffered row count on each tab.
- **Saving in SSIS Studio** highlights the package Save button when you have changes. Save Data Flow keeps its narrower scope, and Properties shows the shortcut without repeating Save for the active package. Unsaved package and Data Flow badges are neutral, and the Save and tab dots use the same theme color.
- **Saving a package without its open editor:** Save wrote the package as it was before the changes typed in an open SSIS editor. It now applies them first and closes the editor.
- **An SSIS editor undoing changes made beside it:** Applying a task, constraint or component editor put back every setting as it was when the editor opened. It now writes only what you changed in it, so a new name from the canvas or an edit in the Properties pane stays.
- **Expressions lost with the editor they belong to:** Saving or closing a package while the Expression Editor was open from a task editor dropped the typed expression. The package is no longer saved without it: the Expression Editor comes forward so that you can apply or cancel it. Closing the package asks first.
- **Extension properties of a renamed component:** Edit Extension Properties reported that the component was not found when its new name had just been saved.
- **Little room for the graphs when comparing plans:** The two inputs, the counts and the statement list now share one row, or two in a narrow window. In each view the outline and the properties open no wider than about a third of the width where there is room for that, and the zoom and Fit batch stay in view while the rest of the toolbar scrolls.
- **Buttons cut off on the BigQuery job card:** With the output on the right in a small window, the card's last buttons ran past its edge. They now move to another row.
- **BigQuery cost prompts and warnings** now show each estimate once and keep Run and Cancel in place when you change where **Don't ask again** applies. The warning badge sits next to the estimate. When a project cannot be found, the suggestion to check the project ID starts a new sentence.
- **AutoRecover and Save Changes** keep the file name visible when a long path needs shortening.
- **About Varia** names both SQL Server and BigQuery in the product description.
- **About Varia** now distinguishes checking for updates from downloading and preparing one. The update button lines up with the status text.
- **Keyboard focus lost after using the BigQuery Session chip:** Choosing a mode or pressing Close with the mouse left the focus nowhere, so F5 and typing did nothing. The focus now stays in the query. If you opened the popover with the keyboard, it goes back to the chip.
- **BigQuery Session popover cut off with many temp tables:** In a short window, the mode switch, Reset and Close were past the bottom edge. The popover now stays inside the window and its list of temp tables scrolls.
- **BigQuery Properties moving when a refresh failed:** The error appeared above the tabs and pushed the page down. It is now a Refresh failed chip in the header. Click it for the error and Retry.
- **SSIS package parameters in local .NET runs** now keep the data types declared in the package. An expression that reads an Int32 parameter gets an integer again, and text values keep their contents.
- **Wrong names and values saved in Package Variables and Project.params:** Text in a number field, or a name such as `Row]Bad::x`, was saved without a word. Such a field is now marked, its tooltip says what is wrong, and Save is refused until you correct it. For a masked secret that does not fit its data type, the type is marked. Evaluated Preview shows the error instead of the value. Packages and projects that already hold one still open.
- **Query Store saying there are no queries while it loads:** The page showed 0 queries and asked you to select one before the list had arrived. It now says that it is loading, also when you press Refresh.
- **View History showing no job checked:** The Log File Viewer opened from a job said "No job checked" until the server had answered. It now shows that job checked and says that its history is loading.
- **Column headings in query editor tooltips** now line up with the values below them when you hover over a table or a procedure.
- **Ctrl+Home in the query editor** now restores the space above the first line. Paging up to the top does the same.
- **Search and Go to Query** no longer call Query History or other tabs with no connection “Disconnected”. A disconnected query still shows its status.
- **Copy Raw in a narrow Cell Preview** keeps its place beside the other controls and shows just its icon when space is tight.
- **Getting Started on a wide screen** now starts at the same left edge as its title.
- **Filtering the guides in Getting Started** keeps the search box in place and the cards the same width, even for a single match.
- **The sample Data Viewer in the SSIS Studio guide** now lines up amounts on the right and shows only the buttons you can use.
- **Comparison cards in the SSIS Studio guide** now appear in pairs, or one per row in a narrow window.
- **Column Lineage saying there are no columns while a Data Flow loads:** The pane, and its Diagnostics tab, now say that they are loading, or that the Data Flow could not be loaded.
- **SQL text landing in the variable field of an Execute SQL Task:** Changing **SQL Source Type** no longer copies the query into the field for the variable or file connection. The query is still there when you go back to **DirectInput**.
- **An Execute SQL Task losing its query:** **Apply Changes** now asks for the variable or file connection when that field is empty, instead of saving the task without a statement.
- **Synchronous outputs of a Script Component:** The check box is now always called **Synchronous (Input 0)**. It used to read **Asynchronous** while it was cleared.
- **Wrong role in the title of the Script Component editor:** The title no longer says **Transform** after you choose another role.
- **Wrong connections in Flat File and OLE DB editors:** The connection list now offers only connections of the right kind. The connection a component already has stays in the list.
- **Short expression box in the Derived Column editor:** The **SSIS Expression** column now takes all free width and shows the whole expression in a tooltip.
- **Two names for Microsoft's editors in SSIS Studio:** Buttons, menus and messages now all say **Windows SSIS editor**.
- **Switching back from the Properties Grid of a task editor:** The button is now called **Editor View** instead of **Native View**.
- **Very wide or tall diagrams in new SSIS layouts:** Tasks and components without any connection now go into a block of rows or columns when a single one would be too long. Diagrams you have arranged stay as they are.
- **Fit to view cutting off large SSIS diagrams:** It can now zoom out further than 20%, so the whole diagram fits.
- **Old component count on a Data Flow Task:** The card now shows the new count as soon as you save.
- **Current value of a precedence constraint:** Its right-click menu now marks **Success**, **Failure** or **Completion**.
- **Disabling a precedence constraint:** Its right-click menu now has **Disable** and **Enable**, like the bar above the canvas.
- **Edit button above the SSIS canvas:** It is now called **Edit…** for both tasks and constraints.
- **Keyboard use of the Control Flow, Data Flow and Event Handlers tabs:** They are now one Tab stop, and **Left**, **Right**, **Home** and **End** move between them.
- **Flicker when an SSIS package opens:** The diagram, the minimap and the zoom buttons now appear together, in their final place.
- **Different icon colors in the SSIS Toolbox:** An item's icon now has the same color in the Toolbox and on the canvas.
- **Unsaved changes in Solution Explorer:** Projects, connections and closed packages changed in Properties now have the unsaved dot. When the changed item is out of sight in a closed folder, project or solution, the dot is on that instead.
- **Open solutions with the same name** now show the folder that tells them apart, in Solution Explorer, tabs, the status bar and notices.
- **Find in Solution in a small window or a side pane:** The search box, the categories and the lists stay in view without a scroll bar. Where space is tight, labels get shorter or become icons, and pointing at one shows its full name.
- **Search counts moving the results:** Searching again no longer wraps the counts onto a second row.
- **Properties beside Column Lineage** no longer repeats its title and Close button, and the list of objects keeps its width when another tab comes to the front.
- **Two Close buttons on a pane in its own window:** Properties and Column Lineage now show one.
- **Saving over encrypted SSIS files:** In a project with the protection level EncryptAllWithUserKey, Project.params opened as an empty list, and saving it replaced the encrypted file and lost its parameters. The tab now says that the file cannot be read. Saves and protection level changes are refused for any package, connection manager, project file or Project.params that Varia cannot decrypt.
- **Setting a secret in Project.params** puts the cursor in the field, and back on the button when you are done. If the value is refused, the cursor stays in the field.
- **SSISDB Override Preview in Project.params** is wider and scrolls into view when you choose an environment. Point at a cut-off value to read it all.
- **Environment Matrix** keeps its toolbar and the More actions button in view in a small window.
- **Connection Manager cards** no longer cut off the expression button, and SQL Workbench stays on the same row as the other buttons.
- **New SSIS Project** keeps its fields in place when you switch between a new solution and the open one, and opens with all of them in view.
- **Recent SSIS items that were moved or deleted:** The message now gives the name of the missing file.
- **Restricted Mode notices** in SSIS Studio now look alike and name the solution or project they are about.
- **Icons in SSIS Studio:** Solutions, projects and packages each have one icon wherever they are listed.
- **Remote Execution Hosts:** Its fields and Show buttons are now as high as those in other SSIS dialogs.
- **Hard to read button labels under the pointer:** Pointing at Run Profile, the main button in the IntelliSense popover or the new rows button of a live grid changed only part of its colors. The label now stays readable in both themes.
- **Options search missed parts of some pages:** Searching Options now finds the SQL formatting rules and profile commands, Clear History, the proxy sign-in, the hint visibility presets, the theme choices, the tab styles, the live previews, the toolbar of Shortcuts and everything on the Remote Execution Host page. Each result has a button that opens its page. Searching for "remote execution host" no longer lists the page in the tree while the results say that nothing matches.
- **Options** offers **Use in SQL Query Editor** when a two-part shortcut needs that scope. The Shortcuts table has a taller header, selected keys keep their outlines, and an empty Mouse view offers **Clear filters**.
- **View ▸ Theme** now changes the mode even when Options is previewing another one. Options follows the menu choice and keeps both pending palettes and your other unsaved edits.
- **Theme changes in Options** take effect without a fade or a false pending edit. If a change elsewhere matches your last edit, the discard prompt goes away. SQL samples follow the editor’s high-contrast colors.
- **Options navigation** keeps the same height on Shortcuts. Environment › General and Query Hints › Appearance wait for you to point at or focus a setting before describing it. Query Hints override rows show the hint and its current visibility.
- **SQL Formatting preview:** The profile takes less space and the preview controls share one row, so you can see a rule and its effect together at the default Options size.
- **Editor settings** show shared alignment changes on both Query Hints pages. Monaco Advanced explains when edits apply, opacity sliders fill to the end, and SQL Formatting leaves room beside each modified rule.
- **The SSIS Timeline showed impossible times while a loop ran:** A task inside a running loop could show many minutes after a few seconds, and hundreds of tasks running at once. Each pass of a task now ends when its next one starts, so its time stays within the time the run has taken and a loop that runs one pass at a time shows a peak of 1x. The canvas Heat Map and the durations in the run's output use the same times. In a long run, the run counts and durations now go on past the 2,000 task runs that the Timeline draws. A task or container that starts after a long loop now has its row while the run goes on, not only at the end.
- **Child package tasks drawn at the start of the SSIS Timeline:** When Local (.NET) runs an Execute Package Task, the tasks of the child package now appear at the time they ran. Before, each call started again at 0. The child package has its own row under the task that calls it, with its tasks below, and the bar of the package that calls it runs on until that package ends.
- **Categories in Options could not be closed with the mouse:** Click the arrow beside a category to open or close it. The page you are on stays open.
- **Undo in Connect replaced what you had typed:** Undoing the removal of a saved connection now only puts it back in the list. The form keeps what you typed, also when it was showing that connection.
- **Choosing another saved connection dropped your edits:** If the Connect form has unsaved changes, clicking a saved connection now asks whether to save them, as closing the window does. A double-click or Enter connects after you answer.
- **Microsoft Entra MFA sign-in started by itself:** Moving into Database Name no longer opens the browser. Use the button beside the field to load the list. While it waits for the browser, the button or Escape stops it.
- **Deleting a connection folder could not be undone:** The message now has Undo, which puts the folder back in its place with its connections.
- **Typing did not reach a file you had just opened:** An opened file now takes the keyboard. This also works when the file was already open, when you drop it on the window, and when it is a plan or a deadlock graph. If you cancel the toolbar's Open, the keyboard goes back to the query.
- **A double-click deleted two folders or connections:** The second click of a double-click on the delete button in Connect no longer removes the next one in the list.
- **New rows showed errors before you typed:** In New Database, a file or filegroup you just added no longer shows an error or disables OK. The error appears when you leave the name empty or press OK or Script, and OK moves to the field. An empty database name is now an error too once you leave it. Filegroup errors are now listed under their own table.
- **Database dialogs** now distinguish a lost connection from an unknown outcome in Take Offline, Bring Online, Detach and Delete Object. A disconnect clears the old session count and list. Object dialogs have one divider below the title and the server file picker shows a complete focus ring. Restore uses matching backup media labels and lines up the warning icon with the first line of the result.
- **Choosing Device in Restore Database showed an error at once:** The Device row now asks for the backup files in a plain note, and the Database and Device buttons stay in place. Restore Files and Filegroups does the same.
- **New Property in Table Properties said "Enter a name." at once:** It now says so only when you leave the name empty or press Apply or Script.
- **Fields with an error lost their red border under the pointer:** The border now stays red.
- **Windows at the wrong text size and place with the view zoomed:** Options, Connect and the other dialog windows, and panels and queries in their own window, now open at the zoom of the main window. A dialog window no longer grows, shrinks or moves each time you open it, also with display scaling. Where a zoom makes it too large for its place, it moves in from the edge of the screen, so its buttons stay in view. Object Explorer in its own window no longer gets taller at every restart.
- **Tab and dialog titles** use a spaced hyphen between the page and its target. SSIS Studio shows the project once on two-line tabs. Git Diff and Recent Deadlocks now have the same names on their commands, tabs and pages.
- **Disconnect did not name the multi-server tabs that use the server:** The question now lists them under the server's own query tabs and says that they stay open.
- **File names were cut off in Restore and New Database:** A field too narrow for its path now shows the end, so you can tell the files apart in Restore As, in the folder and device fields, and in New Database. In Select backup devices, a long folder is shortened and the file name stays whole. In New Database, the name columns are wider.
- **New Database and Restore moved the form while you used them:** Progress now shows beside the title, and messages show under the form. Restore's questions open under the Restore or Stop button. They no longer push the form down.
- **New Database showed the same error twice:** The error now appears once, and Dismiss removes it completely. When there are several steps, they are listed by name.
- **The keyboard could stay on the menu bar after Escape:** If what you were working in was gone by the time you closed a menu, a button of the menu bar kept the focus. It now goes back to the open document.
- **Activity Monitor selection moving to another session:** When the session you selected in Sessions, Blocking or Active Expensive Queries is filtered out or ends, the selection is now cleared, also when another client's session gets the same id. It used to move to a neighbouring row, so Live Plan, Cached Plan, Details and Kill Process acted on that session instead. No session is selected until you pick one, and selecting a whole column or everything does not pick one. Right-clicking a row picks it.
- **An unhealthy availability group could be hidden in Object Explorer:** On a server with running jobs, the group's warning came second and was cut off in a narrow pane. It now comes first on the server's row. While all groups are healthy, the running jobs still come first.
- **No sign of a slow refresh in Object Explorer:** Refreshing an expanded folder on a slow server looked as if nothing happened. The folder's icon now shows a spinner until the refresh is done, and the list stays readable meanwhile.
- **Connect Folder did not say what failed:** Each failed server had a notice of its own, of which only a few fit on the screen, and all of them went away by themselves. Offline servers reported nothing at all. One notice now counts the servers that connected and lists each one that did not, with the reason, and it stays until you close it when something failed.
- **Properties, New Database and Restore did not say that the server was gone:** Database Properties, Table Properties, New Database and Restore Database now show Disconnected in the header, with a Reconnect button when you click it. The grayed buttons give the reason in their tooltips. What you entered is kept.
- **Database Properties still said Normal after the connection was lost:** The green state is hidden until the server is back, in Table Properties too. The tabs of these pages have the same disconnected icon as query tabs.
- **Delete in Schedules seemed to do nothing:** Its question opened below the visible part of the details. It now stays at the bottom edge of the details, with Cancel focused and the confirming Delete in red. Escape cancels too. The toolbar above the schedules wraps in a narrow tab, so Delete is no longer cut off there.
- **Keyboard focus was lost when a run started or stopped:** In New Database and the Properties pages, the focus now moves to Stop when a run starts, and back to OK, Apply or the field you started it from when it ends. That includes a run that ends because the server was lost.
- **A connection folder's count left out saved connections:** The number on a folder in Object Explorer now shows how many of all its connections are open, for example 1/6, including saved ones you have not opened yet.
- **The output said nothing while an SSIS package was starting:** Build & Execution Output now says "Starting the package…" until the first message arrives, and nothing of the previous run is shown meanwhile.
- **The time of an SSIS run jumped back:** The time on the run bar now counts from when you run the package until it ends, with starting the runner included. Its tooltip gives the time that the runner reports, which is the one the Timeline shows.
- **A canceled SSIS run was orange in the output:** Its group is now gray, as on the run bar and the canvas.
- **One failed SSIS task counted several times as an error:** When SSIS or the local runner has given the reason, Varia's own lines about the failed task are no longer further errors. SSIS itself can still report more than one error for a task, and a task that a hybrid run sends to a remote Windows host can still be listed twice. With the local .NET runner, a task that is set to fail now says so in the output.
- **Validate listed problems twice:** A problem that both Validate and the linter find now has one row that names both.
- **The validation result pushed the list of problems down:** It is now in the toolbar of the Problems panel, as a short label, or as an icon where there is no room for the label. Click it for the whole message.
- **The SSIS run bar moved while a package's portability was checked:** Its buttons now stay in place.
- **The buttons of the script editor moved while you typed:** Save and the other buttons now stay in place while the code is checked.
- **Data Viewers and the output covered the Data Flow:** With both open, they now get smaller so the diagram stays usable.
- **The forms of + File, + NuGet and + Lib in the script editor needed the mouse:** The first field now has the focus, and Escape closes the form.
- **The Binding Contract panel left no room for file names in a narrow script editor:** It now stays closed there, and **Bindings** opens it over the code.
- **A shared script that no package uses was labeled Linked:** It is now labeled Shared, and Detach shows only for a script that you open from a package's task.
- **Changed words were hard to see in a text comparison:** The words that differ within a changed line now have a green or red underline as well as their background.
- **View activity opened an empty page after a job had finished:** It now shows Last run once the job you started has ended, and Current run until then.
- **Stop, Start and Restart SQL Server Agent asked their question again when they were done:** The dialog now says that the service is stopped or running.
- **The Script buttons were disabled until you opened the Script bar:** They now work while it is closed, and when there is nothing to script their tooltip says why.
- **"Saving the job…" was cut to a few letters:** The progress in the header of a properties page now shows its whole text, or only the spinner when there is no room.
- **Flow's Run showed one step in the graph and another in the list:** Both now show the same step, whichever one you click. When that step did not run, the message says so. Show in Flow opens on the step you chose in History.
- **The header of Flow's list of steps scrolled apart from its top edge:** It now stays at the top of the panel, with one line under it.
- **Flow checks were hard to read in a narrow panel:** Their text has the full width with the fix button below it, and errors, warnings and passed checks have their own icon colors.
- **The selected step in Job Diff lost its color under the pointer:** It now keeps it.
- **Job names were cut off in the Schedules Timeline:** The schedule's text now gives way first. The bars have the accent color.
- **A filter that matched nothing left the Schedules Timeline saying that no job runs on a schedule:** It now says that nothing matches the filter.
- **The step editor was squeezed in a narrow Job Properties:** Vitals is now closed there, and its button opens it over the page. The buttons above the step show only their icons.
- **Parse moved the fields under the command:** Its progress and "no errors" now show above the command. Errors stay listed under it while you parse again.
- **The history page of SQL Server Agent Properties moved when you changed the size limit:** The Kept after OK column is now always there, the columns keep their widths, and the warning is below Delete history. Long job names are shortened in the middle, so names that differ at the end can be told apart.
- **Read-only SQL Server Agent pages told you how to edit them:** They now say only what you can see and do there.
- **A running job was yellow in the run history charts:** It now has the accent color with stripes, for SSIS runs too.
- **Labels stood far from their fields on a wide window:** The label column of properties pages no longer grows beyond 220 pixels.
- **Tabs and facts moved as counts arrived:** In Table Properties, Peek and the SQL Server Agent pages, tabs keep room for their counts from the start. Table Properties lists Columns and Indexes & Keys last, with a dash until they are counted.
- On **Storage & Layout** in Peek and Table Properties, Vitals keeps the extra details and leaves the storage chart and repeated facts to the tab.
- **Focus on Cancel after closing the connection details question:** When you cancel **Use selected connection details?** in Connect, the focus goes back to **Connect** instead of **Cancel**.
- **Typing did nothing after a saved password was refused:** The focus now goes to the empty Password field, also when Connect opens because a reconnect was refused.
- **The refused password was reported twice in Connect:** The sentence now shows once, under the Password field. On the other tabs it shows above the buttons.
- **Long folder names in Connect hid their count:** The name is now shortened, the count stays visible, and the whole name shows when you point at it.
- **The Connection String tab in Connect moved when you changed an Advanced setting:** It now stays in place.
- **Load projects in Connect did not say what it found:** It now says how many projects it loaded.
- **Advanced settings of a BigQuery connection said they applied at once:** They apply when you save or connect, and the tab no longer says otherwise.
- **Version details in About Varia opened out of view:** The window now scrolls to them.
- **Disconnect did not say what happens to running queries:** It now says that you will be asked before they are canceled.
- **Recovery called every document a query:** The dialog, its command in the File menu and the AutoRecover options now say documents, since they also keep pages such as New Job or Schedules.
- **Release Notes changed the order of the releases:** Choosing an older release no longer moves it. The newest is always first.
- **A failed statement of a script was not marked in Query Plan:** It now says Failed in red, and the SQL of every statement starts at the same place.
- **Actions in Job History's details looked like text:** They are now buttons, and Re-run, Cancel Job and the copy commands are in a **More job actions** menu beside them. **Details** in the header looks pressed while the details are open.
- **A script's statements in Job History's details ran together:** They are now in columns, with Failed in red. In a narrow pane the SQL has a line of its own.
- **Job History's details gave the reason of an error twice:** The message no longer starts with a second copy of it.
- **An extra scroll bar in Query Plan:** Opening **Slot Timeline** no longer adds one.
- **Job details in Messages started with the long job ID:** The short facts now come first and the ID is last, on a line of its own. The button that closes them is now called **Hide job details**.
- **Run Profile moved when you pressed it:** On a result kept in BigQuery, the button now turns into **Stop** in the same place.
- **Load Sample changed size while you used it:** The dialog now keeps its size when you type a number or choose another kind of sample. It also no longer writes "about < $0.01".
- **Save Results to BigQuery Table did not say why a name was refused:** The reason now shows in red under the field. **Load Sample** and **Time Travel** show theirs in the same way.
- **BigQuery's transaction questions used SQL Server's words:** They no longer mention a transaction count or nesting levels.
- **Switched-on buttons looked switched off under the pointer:** In Search Objects, Match Case, Whole Word and Regex turned gray under the pointer, also right after you switched them on. They now keep their color, as do the selected deadlock and process in Deadlocks and other switched-on buttons.
- **Details pane button never looked switched on:** In Search Objects, the button now shows whether the pane is open.
- **Object Explorer lost the keyboard after a click on its title:** A click on the title, the blank space of the search row or the footer now keeps the arrow keys in the tree. It no longer draws a frame around the pane.
- **Similar server names looked the same in Object Explorer's footer:** A long name is now shortened in the middle and leaves out the domain, as on the server's row, so its ending stays readable.
- **Arrow of a pinned server looked like the one that expands it:** A server that stays at the top or bottom of Object Explorer while you scroll now has an up or down arrow, because a click jumps to it.
- **Cut-off types in a narrow Object Explorer:** Next to a long name, a column's type or an index's description could shrink to a single `(`. It is now hidden when no useful part of it fits.
- **Note about results on disk had no margin:** Under Object Explorer's search box, the note now lines up with the lines above it.
- **NULL in column lists where there was nothing to show:** In Peek and Table Properties, Key, Identity, Computed and Default are now empty for a column that has none.
- **Names cut off in Dependencies while there was room:** In Peek and Table Properties, a short **Uses** list now leaves its space to **Used by**. A foreign key also shows the type of the object.
- **Object Dependencies moved when you selected a row:** Some objects added a line to the details, which made the window taller. It now keeps its size.
- **Messages in Object Dependencies looked like part of the wrong object:** Lines such as **No dependencies** now start where the objects under that row would.
- **Read errors looked different from place to place:** In Peek, Table Properties and Schedules, an error now has an icon, Retry and Copy details, and Peek shows it only once. In Object Dependencies it has the icon and the same Retry button, and in Cell Preview and a column's filter the icon and Copy details.
- **Property pages changed shape while loading:** A job, a table, a database or the Integration Services catalog now opens with its buttons in their final places, and what is being read is shown in the header, as it is in New Database and Restore Database. Jobs and tables also show all their tabs and facts at once. The title stays where it is when a job's state arrives, and in a narrow tab a state in the header no longer starts a second line that pushes the page down. New Job no longer shows a job's tabs before its start panel.
- **Delete Column in Table Designer could remove a different column than the one you were on:** Clicking a cell, or moving to one with the keyboard, now ends the earlier row selection. Delete Column, Set Primary Key and Copy then act on the row you are on. A right click on a cell of a selected row keeps the selection, so the menu acts on all the selected rows.
- **Shift+Tab in the first cell of Table Designer jumped forward:** Pressing Shift+Tab while editing the first column's name moved to Allow Nulls. It now stays on the name.
- **A read-only page moved down when it finished loading:** The reason a table, a database, the Integration Services catalog or a SQL Server Agent page is read-only was a line above the page. It is now a Read-only label in the header, and a click on it shows the reason. New Database says there in the same way that you do not have permission to create one.
- **Buttons moved when an SSIS run preview loaded:** The preview in All Executions has its whole header from the start, so Open and Refresh stay where they are when the run arrives.
- **Completion time in red:** When the last message of a run was an error, the completion time after it was drawn in red too while Messages was open. It now has the normal text color.
- **Search jumping to another result:** Searching the results always went to the first match in Result 1, even with another result on screen. It now starts in the result you are looking at, from the active cell on, and moves to another result only when that one has no match. In a result so wide that thousands of matches lie just above the active cell, it still starts at that cell.
- **Last row lost behind Messages:** With the Messages section open under the grid, hiding and showing the output or switching query tabs scrolled the grid up from its last rows. It now keeps its place, also after moving the output to the right and back.
- **SSIS pages that could not be read said Failed:** When an execution, a package's runs, a comparison, a properties page or Execute Package cannot be read and has nothing to show yet, for example after a time-out, its header now says **Not loaded** in the warning color. **Failed** in red is kept for runs that failed. When **Refresh** fails in Execute Package after it was loaded, the header now says since when its values are out of date.
- **A row of filter chips scrolled the page as well:** Turning the mouse wheel over chips that do not all fit, such as the message filters of an SSIS run, moved the chips and the page together. It now moves only the chips until their end.
- **Execute Package said Ready while Execute was gray:** With an event code that is not valid, or no customized logging level, the header now names the field that needs a value and takes you to it.
- **Stars for a sensitive SSIS parameter without a value:** Execute Package showed `********` for it. Stars now appear only when the parameter has a value.
- **References lost its mark in Project Properties:** Adding or removing a reference marked another section in the list on the left. **References** now stays marked.
- **Adding an SSIS environment reference moved the page:** The outcome came as a line above the list. It is now a notification, and the reference you added is selected in the list.
- **Wrong row highlighted on returning to a live list:** Coming back to Integration Services Operations just as a run was added highlighted another run for about two seconds. A row is now highlighted only when it is the one you chose. The same goes for other lists that refresh on their own.
- **Operations kept the title Active Operations after Clear filters:** The page now says **All Operations** once the filters are cleared.
- **Uneven filters in Operations:** The filter fields and **Clear filters** now have the same height.
- **Show errors went away when you pressed it:** On a failed SSIS run the button now stays, and the keyboard goes to the messages.
- **Two scroll bars on the Details tab of an SSIS run:** The page now has one.
- **Columns cut off when comparing SSIS runs in a small window:** Delta, Status and Studio now fit beside a task name of any length. The name is cut short first, and a changed status takes two lines in the narrowest pages.
- **Arrow keys on SSIS page tabs:** The arrow keys, Home and End now move between the tabs of a run and of Execute Package, and through the list of connection managers.
- **Catalog Properties tabs of two servers looked the same:** The tab now includes the server's name.
- **SSIS errors shown twice or in different places:** When a package, an environment, a project, a run or a comparison cannot be read or no longer exists, its page now says so once, in the middle, with what you can do.
- **Pin as Baseline and Compare Results in the palette:** Right after a run they were not available until you clicked a grid, and did not say why. They now take the first result when no grid was used yet. When they or Compare with Previous Result can't run, they say why.
- **Canceling a query counted as an error:** Your own cancel no longer adds to the error count or puts an error mark on Messages, in a multi-server run either. If BigQuery may still bill a script you canceled, the Messages line stays under its results. The line under the grid now says that the query was canceled, timed out or stopped on an error, instead of listing all three. If an error came before the cancel or the timeout, it names those two. When a failure on another server stopped the result, it says that.
- **Failed sorts and filters:** The reason was cut off in grey text beside "Completed" and went away after a few seconds. It is now an error notification with the whole text that stays until you dismiss it or the same action fails again on that result. Failed highlights, comparisons, Pivot updates and Combined rebuilds are shown the same way. A failed comparison names its two results.
- **Client Statistics cut off:** At the default output height, or in a small window, the tab had two scroll bars, and its notes line was out of view. Now only the table scrolls, and the notes line stays visible below it. The notes open over the report, so all of them show and nothing moves.
- **Pivot fields pushed out of view:** After a build, and more so after a refused one, notes and errors at the bottom of the Pivot panel left almost no room for the fields. A refusal now shows under Columns, and the notes are at the end of the fields.
- **New Query starting in a dataset called "master":** From Search Objects on a BigQuery connection, New Query chose a dataset that does not exist. It now starts in the connection's default dataset, or in none when the connection has none. The same goes for Job History, Query Plan and other BigQuery pages, and for a file opened from them. On SQL Server, New Query from Search Objects now starts in the connection's default database instead of always in master. From a BigQuery page whose server is disconnected, New Query opens a BigQuery query instead of a SQL Server one.
- **One row of data in a new comparison:** At the default output height most of the room went to the bars around the grid. The separate Comparison row is gone: its row count and filters are now beside the result tabs. In a narrow pane the counts give way first, then the comparison's name is cut short, so its tab always keeps its close button. When nothing differs, the line under the grid says so instead of a notice above it. In a short output, the line that sums up selected cells is left out so the rows still show. Stacked results scroll to a comparison when you make it or ask for it again, and give it room for about four rows. Compare with Previous Result also moves the focus to it, so the arrow keys work there. In an output too short for that, the arrow keys scroll the stack along with the selected cell.
- **Comparison toolbar jumping:** The buttons moved left and back on every change of Rows, Layout or Exact text. They now stay where they are while the results are compared again, when Exact text or a kind of change is pressed, and when you step through the differences. In stacked results they also stay when a notice or some of the rows go.
- **Comparison buttons cut off in a new window:** After you moved a query with a comparison to its own window, Save and Column Profile were past the window's edge until you resized it. The toolbar now fits the window from the start.
- **Double-click on a splitter between short results:** The first click already moved the splitter when the results did not fill the output, so the double-click missed it and the sizes were not reset. A click without dragging now moves nothing.
- **Stacked results moved after switching queries:** After you pressed a comparison's options, and perhaps dragged a splitter, showing another query and coming back gave every result a new height. They now keep the heights they had while the output is as tall as before.
- **SSIS run status frozen after closing its tab:** Closing a package's tab while it ran, or closing its Data Viewers panel, left the Run Bar on Running and its log stopped, also after you pressed Stop. The run now keeps reporting: when you open the package again, its log goes on, and after Stop the bar shows Canceled. Its data viewers stay closed until the next run, and the panel says so.
- **View History keeping an error log beside the job history:** With an error log open in the Log File Viewer, View History split the page into four small panes. It now shows only the job history.
- **Open Job and Stop Job offered for sessions that run no job:** The first right-click on a session in Activity Monitor offered both, and choosing one gave an error. They are now off from the first click unless the session runs a job.
- **Activity Monitor listing one of Varia's own sessions:** With Varia's own off, a sleeping session of the monitor itself could stay in the list for minutes. It is now hidden like the others.
- **The No end date button of a schedule added an end date:** It is now a checkbox beside the end date. Uncheck it to set one: the date starts a year ahead instead of today, which would have ended the schedule at once.
- **Save and Reload dimmed in an Agent tab beside the active one:** With two tabs side by side, a job, alert, operator, schedule, proxy or credential with changes looked as if it could not be saved until you clicked in it. The buttons in its header, and Refresh in the other Agent pages, now depend only on that tab.
- **Recovered Agent changes and table designs that could not be saved:** After a crash, a recovered SQL Server Agent page or Table Designer draft never connected again if its server was added since Varia last closed normally. It now does as soon as you connect to the same server with the same account and settings. With another account or other settings, or for a copy saved by an older version, the message under **Kept from last session** or **Restored** lists the open connections to that server with **Use this connection**, and has **Connect**.
- **Agent pages looking connected after a disconnect:** Job Properties, Schedules, alerts, operators, proxies and credentials kept their last state, and SQL Server Agent's overview still said Running. These pages, Job Activity Monitor, the Log File Viewer and a run's page now show Disconnected, which opens a message with Reconnect. New schedule, Duplicate and New Operator are off until the server is back; New Operator used to open on another connected server.
- **No way to choose a package after changing a job step to SSIS package:** The step kept its old text, and the package fields came only once you had deleted it. A Choose a package… button now clears the text and opens the fields. Undo in the message puts the text back until the step has a command again.
- **The first letter typed in a shared schedule moved the field:** The notice about the other jobs now shows as soon as you select the schedule, in the Schedules page and in Job Properties, and becomes the warning in the same place when you change something. It keeps its height while the job names load and when you attach another job. The columns of the schedule list no longer move either, and a dot after the name marks unsaved changes instead of the word "edited".
- **Recent Expensive Queries filled up with Varia's own queries:** In Activity Monitor, the queries Varia runs by itself to monitor and browse the server are left out of Recent Expensive Queries, and the places go to other queries. The status line says so, and Show, Varia's own lists them again. Queries that an older version of Varia ran still show until SQL Server drops them from its plan cache.
- **Clicks on query hints doing nothing:** A click on a hint's label, or on the gap it makes in a line, left the caret where it was. It now goes to that place in the SQL.
- **An open SSIS editor showing old settings:** Changing a task, constraint or component in the Properties pane or on the canvas left its open editor showing what it had before. An editor in which you have changed nothing now shows the new settings at once.
- **Unrelated commands in the header's Search:** Typing a table name listed commands that only had its letters scattered through their names, above the table. Those are now left out, and commands that cannot run at the moment come last.
- **No sign that Cancel was pressed:** While the server took its time to stop a query, the button still said Cancel and its time went on. The button and the output's status line now say Canceling… until the query has stopped, and so do the tab's tooltip and the query window's status bar, if you have turned that on. **Query › Cancel Executing Query** is unavailable meanwhile.
- **Failures on the SQL Formatting page easy to miss:** Importing a file that is not a formatting profile showed technical text in small gray type. It now says that the file is not a formatting profile and that nothing was changed. Failures on this page appear in red with an error icon until you try again or choose another profile.
- **BigQuery cost hints gone after the first run:** The badge and the marks in the text disappeared once a query had run in its session. They now stay. If a run may have changed the session's default project or dataset, or made a temporary table, the badge says which tables are not checked and why.
- **Escape ignored by a prompt after clicking a query's tab:** The cost, safety and Run Mode prompts left the keyboard on the tab, so Escape and Enter did nothing. After a click on the query's own tab, the prompt that Execute opens now takes the keyboard.
- **Pause box and target menu over other work:** The Paused at Start box stayed on top of SQL Workbench, and over another package it moved to the corner of the window. It now shows only while its own package is in front, and is there again when you return. The execution target menu and the More actions menus close when you switch workspaces or packages.
- **Clicking a category in a filtered Options tree:** It opened the category's first page even when that page had no match. It now opens the first page listed under it.
- **Options descriptions flickering between rows:** The panel under the page switched to the first setting in every gap between two rows. It now keeps the last row's text until you reach another.
- **Options page growing and shrinking during a search:** The description panel went away when a search or the Modified filter had no settings to show. It now stays and says what you can do.
- **Options page moving when saving failed:** A conflict or an error pushed the rows up. It now takes the place of the description, and on Shortcuts it lies over the bottom of the page and brings the mouse gesture it is about into view. An error can be dismissed, and goes when you open another page.
- **Settings that had no effect looked usable:** Proxy server and Bypass proxy for are now gray while nothing uses the proxy server, and Word wrap column while lines wrap at the window's edge.
- **Options refusing to save because of a hidden color:** On Editor Tab and Status Bar, a wrong custom color stopped Apply and OK even after you chose another color mode, which hid its field. The field now stays until the color is right.
- **SQL previews in Options unlike the editor:** Their font, line height, bold and italic now follow the query editor and the color theme.
- **Formatting profile lists changing width:** On SQL Formatting, a long profile name made its list wider and moved what was beside it. The lists now keep their width and show the full name in a tooltip.
- **Renaming a formatting profile:** Rename now selects the old name, and the field shows how many of the 64 characters are used.
- **Remote Execution Host page unlike the other Options pages:** Its fields and switches are now rows with the label on the left, in plain words.
- **No reason why New Database's OK was off:** Its tooltip now says what is missing.
- **Locked cells in New Database and Attach Databases:** They looked editable. They are now dimmed like other locked fields.
- **Take Database Offline after it succeeded:** Drop All Active Connections could still be changed. It is now off once the database is offline.
- **Take Database Offline moving when you checked Drop All Active Connections:** A note appeared and pushed the rest down. It is now the checkbox's tooltip.
- **Password refused by the server's policy:** New Login and Login Properties now go back to General and select the password, whichever page you were on.
- **Orphaned users note in Delete Object:** For a login it said that its database users are not deleted, also when you had chosen to delete them. It now covers both cases.
- **File list moving when the server file picker failed:** The error now takes the place of the note above the list, so a double-click hits the file you meant.
- **Buttons without a border in database dialogs:** Those in New Database, Restore Database and Object Dependencies now have the same border as other buttons.
- **SQL moving sideways on every run:** The hints written into a query, such as column types and `ORDER BY` names, stay in place while the query runs and change once, when new ones are ready. They used to disappear and come back, moving the text beside them each time.
- **Flash of red and blue on quick queries:** A query that is over in a few milliseconds no longer turns Execute red, grays the controls around it and colors the status bar and the output's status line for an instant. The running look appears once a query has taken 0.3 seconds, not counting the time a question before it waited for your answer. Cancel still works from the start.
- **BigQuery cost hints missing for some joined tables:** Tables joined after an array read `WITH OFFSET`, after a `|>` stage, after a name such as `options` or `pivot`, or inside parentheses, also doubled ones, are now checked like the others. A partition filter that comes after a name such as `offset` or `t.order`, or after `LEFT(...)` or `RIGHT(...)` in a join's `ON`, is now seen, so the table is no longer reported as unfiltered.
- **`SELECT *` not expanded for joins on `LEFT(...)` or `RIGHT(...)`:** With one of these functions in a join's `ON`, the words after it were read as more tables. Expand `*` was refused, for SQL Server and BigQuery, and BigQuery's wide-table hints could be missing. Only the joined tables are read now.
- **Rows of the SSIS Problems tab that went nowhere:** Clicking an unused variable, a hint about the whole package or a connection that Validate found did nothing. The variable now opens in the Variables pane, the package in Properties and the connection in Connection Managers. A row with nowhere to go no longer shows an arrow.
- **No sign that a package had ended while you were in SQL Workbench:** The SSIS Studio tab in the title bar now has the same dot as SQL Workbench has for a finished query. Its tooltip names the package and says whether it succeeded, failed or was canceled. The dot goes away when you switch to SSIS Studio.
- **Saving a Data Flow moved its components:** A component you had just added or edited grew when the Data Flow was saved, and pushed others aside, sometimes out of view. It now has its full height as soon as it is added, connected or its editor is applied. A Row Count, Multicast, Sort or other component without columns of its own shows the arriving ones at once, and the paths count them. One that grows by an edit, a metadata refresh or the save and has no room moves to a free place nearby. Where a connected one would have to go far, its neighbors move a little instead.
- **Extra error output of new components:** A new Script Component source or destination was saved with an error output that the designer did not show. It is now saved without one. A new component from an installed extension could be saved with a second error output. It is now saved with its own only. A new Copy Column was also saved with an error output it does not have, and no longer is.
- **Renaming a Data Flow component changed another one:** After renaming a component such as `Load`, the columns and paths of one named `Load.v2` were renamed too and lost their connection. Now only the component you rename changes.
- **Buttons of a page beside a query turned gray:** With Operations, Activity Monitor, Job Activity Monitor or another page next to a query, clicking in the query disabled the page's Refresh, Pause and other buttons although they still worked. A page's buttons now depend on that page only.
- **A highlighted SSIS operation with gray buttons:** When a tile or a filter in Operations took the selected operation out of the list, the next row was highlighted but Open stayed gray. Now no row is highlighted until you choose one, with any key or by a column's header, and its buttons then work. After a refresh takes an operation away, Enter and the row's menu work on the row that is highlighted.
- **Filters of a paused Operations list that did nothing:** The list kept its old rows, or said that no operations match, without saying why. The header now says that the filters apply when you resume, and Refresh is gray while the list is paused.
- **SSIS values of the wrong type were noticed only by the server:** Text such as "abc" for a whole number, or "next week" for a date, is now marked as you type in Execute Package, with a note of what the value must be, and Execute stays off until you correct it. Adding a variable to an environment, changing its value, binding a parameter and entering a sensitive value while cloning an environment work the same way.
- **Find and Export pushed the rows of a Data Viewer down:** With both open, half of the visible rows were gone. The Find box now floats over the end of the column headers, and Export asks for the format in a small window above its button. A notification says how the export ended, and also when Pause, Resume, Next Buffer or Detach fails.
- **SSIS Operations Open beside hid the execution list:** Choosing **Open beside** from an execution preview in **All Executions** now keeps the list on screen in a narrow group, where only "This execution is open in its own tab." was left. The list also stays when you open another run beside it from the list, and when you close the run's tab.
- **Stop Operation offered for an operation that had ended:** The menu of a finished operation in Operations showed Stop Operation as available when the operation was not selected yet, and choosing it said that something had changed. Stop Operation and Open now turn gray in the open menu when they do not fit the operation.
- **A run opening behind the menu on a Mac:** In All Executions, Control+click on a row opened its menu and, a moment later, the run beside the list. It now opens only the menu, as a right-click does.
- **Selected entry of Query History hard to read in high contrast:** With a Windows contrast theme on, the database, query text, time and row count kept a gray that hardly showed on the highlight. All of the entry now has the theme's own text color for selected items.
- **SSIS diagrams that ignored high contrast:** Control Flow, Data Flow, the minimap and the package comparison kept Varia's dark or light colors with a Windows contrast theme on. They now use the contrast theme's colors. The lines between tasks then all look the same, so Failure and Completion are written on them.
- **BigQuery execution plan that ignored high contrast:** The graph stayed dark with a Windows contrast theme on. The plan now shows its stages as a list while such a theme is on, and the graph again when you turn it off.
- **Query hints that ignored high contrast:** The labels and buttons in the query text kept their dark or light fill with a Windows contrast theme on. They now use the contrast theme's colors.
- **No lines between panes in high contrast:** With a Windows contrast theme on, Object Explorer, the editor and the results ran into each other, and a splitter did not show that it was hovered or had the focus. There is now a thin line between them, and the splitter you point at or move with the keyboard is highlighted.
- **Plan buttons that did nothing in high contrast:** With a Windows contrast theme on, an execution plan shows no graph, but Minimap, Row flow, zoom and the other buttons for the graph could still be pressed. They are now gray and say why.
- **Row numbers that looked selected in high contrast:** With row size bars on, the bar behind a row number had the color of a selected row. It is now a thin gray line under the number.
- **Pressed buttons that did not show it in high contrast:** The switches in Table Designer's toolbar, and Choose Columns and Pin as Baseline in the results toolbar, looked the same on and off or kept Varia's own colors. They now have the contrast theme's highlight while on or open.
- **Disabled buttons too faint in high contrast:** Buttons and fields you cannot use were gray and also half transparent. They now have the contrast theme's own gray at full strength. One that is also selected or pressed has a thick gray edge.
- **Keyboard focus hard to see on selected buttons in high contrast:** With a Windows contrast theme on, the focus ring kept Varia's own color on highlighted menus, comparison buttons, and the operators and alert methods of SQL Server Agent. It now has the color of the button's text.
- **Selected operator column that ignored high contrast:** In SQL Server Agent's Operators, the column of the selected operator kept Varia's own colors. It now has an outline in the contrast theme's highlight.
- **Workspace switch hard to read in high contrast:** The connection dot and the count on the active workspace hardly showed on the highlight. They now have the colors that go with it.
- **Failed SSIS runs and overlapping schedules lost on a white contrast theme:** The yellow of failed runs and tasks, and of overlaps in the Agent schedule timeline, hardly showed on white. These bars now have a dark edge, and thin ones keep their color.
- **Faint arrows in the deadlock graph in high contrast:** The arrows and labels of the processes you had not selected were faded. All are now at full strength, and the selected process has thicker lines.
- **No lines in dialog tables in high contrast:** The rows and columns of tables in the object dialogs ran into each other. There are now lines between them.
- **Empty SSIS properties drawn as a thick line in high contrast:** A read-only property without a value looked like a bar across the Properties pane. It is now just empty.
- **A key pressed after closing a tab's menu could close the tab:** Right-clicking a tab left the keyboard on it, so Backspace or Delete closed it. If you choose nothing in the menu, or press a shortcut that is not for a tab, the keyboard now goes back to where it was, or to the document on screen if nothing had it. This also holds when you switch workspaces over the menu and come back.
- **Two-key shortcuts did nothing over an open menu:** Ctrl+K Ctrl+\\, which a tab's menu shows for Split Down, now splits that tab while the menu is open. After Ctrl+K over a menu, the next shortcut is no longer lost.
- A two-part Close or Pin shortcut started over a tab’s menu acts on that tab, even when Object Explorer had focus.
- Closing another tab from its menu returns the keyboard to the editor or control you were using.
- Clicking an SSIS Studio tab puts the keyboard in its canvas or script editor.
- After you cancel a tab drag, you can type in the document again without clicking it first.
- **The keyboard was lost when a panel closed, opened or moved:** Typing and F5 did nothing until you clicked. The keyboard now goes to a panel that is still open, or to the one you opened or moved, in SSIS Studio too. Resetting or loading a window layout keeps it as well.
- **Variables and Column Lineage opened without the keyboard:** Opening one from the Window menu, or with its button, now puts the keyboard in it, as Properties does. It stays there when the panel turns to another package, when you delete a variable or save, and in Properties when the property you were in is not there for the next object.
- **Opening a Data Flow from the Control Flow lost the keyboard:** Its canvas now has it, so keys work without a click first. It also has it when Column Lineage comes up over the panel you were in.
- **Switching SSIS tabs with Ctrl+Tab lost the keyboard:** It now goes from one package's canvas to the next, so keys work there at once.
- **Typing did nothing right after Varia started:** The query on screen now has the keyboard, also when your last tabs are restored. An SSIS package has it on its canvas as soon as it is loaded. A panel or query that reopens in its own window has it there when you come to that window. So does a window that opens when you load a saved window layout.
- **Tab names cut off the table or database:** Tabs of the table designer, Properties, Restore, comparisons and SQL Server Agent now shorten the name of the page first, so you can tell two tables apart.
- **The caret position moved in the status bar when the SQL check changed:** The SQL label now comes before the line and column, so they stay in place, as do INS, the line endings and the encoding. They no longer move when the first memory figure appears either.
- **Query windows grew taller at every restart:** A query or panel in its own window now comes back at the size it had.
- **Menus stayed open over the other workspace:** The Plan menu, the Execution Target menu in SSIS Studio and other menus, filters and cards now close when you switch workspaces with the keyboard. The list of tabs out of view and the search options close too, and are no longer open when you come back.
- **Old text cut off in a comparison switched to side by side:** After an inline view, the old text ran past its edge while the new text wrapped. Both now wrap, in Semantic SSIS Diff, in the Tier B script preview, and with word wrap on also in object and Agent job comparisons.
- **The Side-by-Side button in Semantic SSIS Diff:** It changed its width and moved the language list beside it, and a filter or a change without code put the layout back to the default. The button keeps its width, and the comparison tab keeps the layout you choose.
- **Find in Solution not saying that an unloaded project was skipped:** It said there were no matches. It now names the unloaded projects it skipped, with a **Load** button that loads them and searches again, and says so when no project was searched. Quick Search also counts them.
- **Errors in New SSIS Project half hidden behind the buttons:** Each error now stands under its field, and the first field with one gets the focus. A project or solution name with characters such as `/` or `?` is refused in the form, in plain words.
- **`Project.params` promising to keep a secret that is not saved:** Projects with `DontSaveSensitive` or `ServerStorage` never write secrets to the file. The tab now shows **Has value, not saved to file** for them, says so after **Set Secret**, and a save tells you how many secrets were not written.
- **A name typed after Add Variable or Add Parameter lost:** The focus stayed on the button, so a space in the name added a second row. The new row's name is now selected, ready to type over, and a filter that would hide the row is cleared. With the variables filtered to one kind of scope, the new variable goes into a scope of that kind. Saving with `Ctrl+S` leaves the cursor in the name.
- **An object chosen in the list of SSIS Properties not selected on the canvas:** The pane showed one task while **Edit**, **Rename** and **Disable** on the canvas still acted on another. Choosing a task, constraint, component or path there now also selects it on the design surface that is shown and brings it into view. While Properties is pinned, only the pane changes.
- **Buttons cut off and the code out of sight in Semantic SSIS Diff:** In a small window the header is now lower and none of its buttons are cut off. The counts stay on one line, the change filter becomes a list, and the diagram gives room to the code and keeps its tasks clear of the legend and the zoom buttons. The **Close** button is gone, because the document tab has one.
- **Unreadable property table in Semantic SSIS Diff:** In a narrow pane the status lay on the new value, and values broke every few letters. The status now has room of its own, and the table scrolls sideways when the pane is too narrow for it.
- **An empty Binding Contract panel beside shared scripts:** It took half the width of the code to say that there is nothing to bind. The panel now opens by itself only for a script with contract slots. **Bindings** still opens and closes it.
- **Two package variables with the same name:** A failed save pushed the grid down with a message that stayed after the name was corrected and named the scope by its internal name. Both names are now marked as you type. Saving shows a notification with the name of the scope, clears a filter that hides the two, and puts the cursor in the one you added. The notification goes with your next edit.
- **SQL status bar icon stayed gray on errors and warnings:** The icon beside the SQL status label now uses the error color for errors and the warning color for warnings, incomplete analysis and unavailable IntelliSense, while the words stay gray.
- **Reload Themes showed a warning when nothing was wrong:** A clean reload now shows a short notification that goes away by itself, instead of an amber notice that stayed until dismissed. When only a folder warning is listed, the notice no longer says "0 have problems."
- **Deleting a saved window layout could not be undone:** The Workspace layouts dialog now shows **Undo** beside "Saved layout deleted." until your next action or until you close the dialog.
- **Grayed Object Explorer menu items did not say why:** Pointing at a disabled action (such as Rename or Take Offline on an offline database) now shows the reason in its tooltip and exposes it to screen readers.
- **An error waiting behind three open notifications was easy to miss:** The status bar bell now turns red when an error is queued behind open notifications, and the line under the stack names how many errors are waiting with an error icon.
- **Alt gave File focus with no highlight after clicking the workspace switcher:** The focused menu bar item now stays highlighted whenever the menu bar owns the keyboard.
- **Pane dividers covered the results grid's focus outline:** The outline had no side next to a divider. It now closes on all four sides. The dividers are a thin line until you point at them, and are as easy to grab as before.
- **Closing the IntelliSense or Memory popover with Escape left focus on the status bar:** When opened with the mouse from a query, pressing Escape or clicking the button again now returns focus to the query. Keyboard openings still return focus to the status bar button.
- **Backend crash notice jumped sideways and grew on a Production connection:** The environment tag now stays in one place before the backend status, and **Reconnect All** and **Reconnect…** stay in place (disabled until the backend is ready) so the notice never shifts under the pointer.
- **Moving along the menu bar blinked between menus:** Switching from one open menu bar menu to another now replaces it in the same frame without fading from transparent.
- **Docking compass drew two mismatched drop previews on inner cells:** Only Varia's own drop preview now shows on every compass cell, matching outer cells.
- **Servers and results said the backend restarted when it had stopped for good:** Server rows, lost results, live grids and the Execute tooltip now say the SQL backend stopped. The server row, the Execute tooltip and the empty output pane say to wait while Varia restarts it, and to restart it yourself only once Varia has given up.
- **Header search in SSIS Studio promised queries and objects:** The title bar search box now says "Search commands and the solution" in SSIS Studio, and its hint fits without being cut off.
- **Refused server drops still offered Shift-drag:** Dragging a server onto a non-query tab such as Activity Monitor (or a running query) now shows only the refusal reason without a Shift-drag hint.
- **Tab reordering showed a half-tab fill over tabs and a thin line at the end:** Reordering tabs now shows the same 2 px edge line between tabs everywhere.
- **Server drag marks on query tabs appeared on the top edge and left non-query tabs bright:** The dashed target line now sits under each query tab, non-query documents dim while dragging, and the new-query card over an empty tab strip opens near the pointer.
- **Indexing Stop button touched "SSIS Studio" in the status bar:** The "SSIS Studio" label now has the same gap and divider after indexing and Agent status segments as the other status bar parts.
- **Two package variables or project parameters edited as one:** Renaming one and giving its old name to a new one in the same save made the two share an identity: a change to one changed both, and the new one could take over the other's secret. `Project.params` could not be saved again after that. The new one is now a variable or parameter of its own, and files saved that way are repaired by the next save. Deleting one of two such variables and renaming the other in the same save leaves the other's settings and secret alone. **Set Secret** asks you to save first when a name still belongs to a renamed or deleted parameter.
- **`Project.params` moving down after every save:** A message that the parameters were saved stayed above the grid. The button and the tab already say so, and it is gone. In `Project.params` and Env Matrix, failures and other messages no longer move the rows either, and an empty grid says why it could not be read. A failed Find in Solution is shown in the place of its results.
- **Warnings above the rows of Env Matrix:** Warnings about the whole matrix, such as a server that needs Windows Authentication, pushed the rows down. They are now behind a notices button in the toolbar.
- **Properties claiming an open package is gone:** Opening a package emptied the Properties pane, which said "Selected object is no longer available" and named a file that does not exist before the same properties came back. The properties now stay while the package opens, and if it cannot be opened the pane says so. That goes for tabs that come back at startup too, and what you changed in Properties before such a tab was there continues in it, unsaved. **Open** then brings that tab forward without asking about the changes.
- **Raw JSON as the answer to an empty variable or parameter name:** Saving Package Variables or `Project.params` with an empty name showed the error as program data. The name is now marked, and **Save** asks for it and puts the cursor there. A filter no longer hides a row whose name you cleared. Any other request that SSIS Studio cannot accept is answered with a sentence too.
- **An old error after a save in SSIS Properties worked:** When a save failed, its message stayed until you closed it, also over the **Save** button, and even after a later save had worked. It now goes when you change something, save again or revert.
- **A package opening before you answered about its unsaved properties:** From a search result, or from **Task Settings** of a script, the tab opened behind the question whether to save what you had changed in Properties, and Cancel left it open. It now opens after **Save** or **Don't Save**, and stays closed on Cancel.
- **Changes made during a save lost in Package Variables and `Project.params`:** What you typed, added or removed in the moment before a save was done went away again, and the button said **Saved**. It now stays, unsaved, for the next save.
- **`Ctrl+S` not saving Package Variables:** With an open package that had no changes of its own, the key and **File > Save** did nothing while you edited its variables. They now save the variables while the focus is in that pane.
- **The wrong secret under a reused parameter name:** Renaming a sensitive parameter to the name of one deleted in the same save gave it the deleted one's secret. When two swapped names, both ended up with the same secret. Each now keeps its own.
- **New query opening disconnected when no query is open:** With a server connected and no query open, New Query opened a query without a connection. It now uses the server and database selected in Object Explorer, or the only connected server. The same goes for New Query from a tab that belongs to no server, such as Getting Started.
- **Expression previews used the last saved variable values:** A value you changed in Package Variables without saving was shown in the grid, but the Expression Editor opened from there and the Evaluated Preview still calculated with the old one. Both now use the values in the grid, and the preview is calculated again when a variable it uses changes. An expression that names a variable you renamed or deleted in the grid shows an error, and so does one that uses a value that does not fit its type, such as abc in an Int32 variable.
- **New mapping rows named variables that do not exist:** Add Parameter, Add Result Mapping and Add Mapping filled in User::Param1, User::ResultSet or User::CurrentItem. A new row in the Execute SQL Task and Foreach Loop editors now starts empty and suggests the variables of the package, and the field is marked when the package has no variable of that name. A row that is left without a variable is no longer applied: Apply Changes leads to it and asks for one.
- **Two new columns with the same name in Derived Column:** After you deleted a row, Add Derived Column could give the new one a name that was already there. It now takes a free name, as do a new branch in Conditional Split and a new connection in the Script Component editor.
- **ADO.NET Source and Destination did not say that their connection cannot be set:** Their editors now say at the top that the connection and the columns have to be set in Visual Studio, as other components do.
- **Dragging a task into a container removed its precedence constraint without a word:** A constraint cannot cross a container border, so moving a task into or out of a container removes its constraints to the tasks it leaves behind. A message now says how many were removed, with an Undo button.
- **A task dragged from the Toolbox did not show which container takes it:** The container under the pointer now turns green, as it does when you move a task that is already on the canvas. Shared scripts and blueprints do the same.
- **A name that is taken or not allowed was dropped without a message:** The editors of tasks, containers and Data Flow components now stay open and say under the name what is wrong with it. Properties shows the same message and goes back to the earlier name.
- **Connecting two tasks rearranged the diagram:** In a package without a saved layout, a new precedence constraint moved the tasks and resized their container. It now only adds the line, and deleting a task or a constraint leaves the others where they are. Paths and components of a Data Flow do the same.
- **A constraint could wait for an expression that was not there:** When the operation of a precedence constraint uses an expression, Apply Changes now asks for one if the field is empty. The For Loop editor does the same for EvalExpression, also in its property grid, unless a property expression sets it. The samples in these fields start with e.g., so they are not taken for values.
- **The bar over the canvas said Success for a constraint that uses only its expression:** It now says Expression, and Success · fx when both count.
- **Choosing a shared script and pressing Apply linked nothing:** Apply and Edit Script… in the Script Task and Script Component editors now link the chosen script first. Linking saves the package. If that fails, the editor stays open and says why. The package cannot be changed while the script is being linked, and a save or a close that you start meanwhile waits for the link and then goes on. A value typed in Properties meanwhile is applied after the link. Your earlier changes in the Control Flow can still be undone after a link. The script a task runs now is marked Current instead of Active.
- **A package reloaded from disk could leave an empty canvas and an item that no longer exists in Properties:** When none of its tasks would be in view after the reload, the diagram is fitted, also when its tab was in the background or you used Retry. Otherwise the canvas keeps its place, and the Data Flow canvas now does too. Properties goes back to the package when its item is gone and otherwise keeps what you chose there. The results of an earlier Validate are cleared, also when you had closed the package's tab.
- **The canvas of an SSIS package did not show that it had the keyboard focus:** It now shows the same ring as every other control when you reach it with the keyboard.
- **No key selected a single task on the canvas of an SSIS package:** An arrow key now selects the first task when nothing is selected, and Alt+Down and Alt+Up go to the next and the previous one. The same keys work in a Data Flow.
- **A renamed Script Component lost its script:** Renaming a Script Component and saving removed its code from the package and its link to a shared script. Renaming its Data Flow Task or a container around it broke the link too. The script and the link now stay, also when you undo the new name after saving.
- **A renamed Script Task could lose its shared script:** In a package whose tasks have no ID yet, renaming a linked Script Task or a container around it and saving broke the link. The link now stays.
- **The expression of a variable lost in Package Variables:** **Apply Expression** changed nothing when you had saved a new variable while its Expression Editor was open, or when the pane had moved to another package or was closed. The variable now gets the expression, and the pane goes back to its package. If the pane has unsaved changes of another package, or is closed, a message says where the expression went. If the variable is gone, a message says that the expression was not applied.
- **Saving a renamed Data Flow component took it out of Properties:** After the save the component was no longer selected, Properties showed the Data Flow Task, and what you were typing there was lost. A second new name could then go to the task instead of the component. The component now stays selected and shown, and the text and the focus stay in the field.
- **Variables lost when a script was given to a Script Task or Script Component that had none:** Variables chosen before there was a script were removed from the package when you linked a shared script or created a script. They now stay.

## [0.13.2] - 2026-12-26

Fixes for 495 problems found by going through every screen in Varia, big and small\. The worst could overwrite someone else's changes to an SSIS package, send a command to the wrong Agent job, or drop rows in a Data Viewer\. Results layout is now kept per query tab, you can resize the messages under results, and F5 runs the query from the results\. A few commands moved or have new names, listed under Changes to everyday use\.

### New and improved

- **Results layout is per query tab:** Each query tab now remembers its own results layout until you close the tab or Varia\. That covers Tabs or Stacked, white space, text sorting, Row Size, Column Profile and Cell Preview\. You can also limit Column Profile to selected columns, and closing Cell Preview in one tab keeps the values you pinned in others\. The defaults are in Options\.
- **Resizable messages under results:** Drag the divider above the messages to resize them, or double\-click it to go back to automatic\. Each query tab keeps its own height\.

### Changes to everyday use

- **F5 works from the output:** F5 now runs the query when the results, messages or plan have the focus, as in SSMS\. If you assigned F5 to something else there, your shortcut wins\. To get the old behavior back, remove the Query Output shortcut in Options\.
- **Select All selects the query:** Ctrl\+A \(⌘A on macOS\) used to select labels across the window if the focus was outside the editor\. If the focus is on a tab, a bar around the query or nothing at all, it now selects the active query\. In release notes and other read\-only text, it selects that text\.
- **Middle\-click closes a tab:** You are still asked about unsaved changes\. If you close tabs by accident, set a modifier key in the Mouse view of Tools › Options › Environment › Shortcuts\.
- **Close All But This keeps pinned queries:** It used to close them too\.
- **Results commands were renamed and moved:** The toolbar, menus and command palette now use the same names: Cell Preview Panel, Column Profile, Row Size, Pivot Results, Compare Results, Choose Columns and Results as Tabs\. In the grid's menu, Copy Raw is under Copy Special, sorting by another column is under Then Sort, the display switches are under View, and the pivot commands are under Pivot\.
- **Shorter column header menu:** Commands for a cell or the whole result, such as Export All Results to Excel, are no longer on the header\. Right\-click a cell to find them\. Most are also in More results tools\.
- **Single and double click in SSIS Studio:** In Solution Explorer, a click selects an item and shows its properties\. Double\-click or press Enter to open it\. In the Data Flow Toolbox, a double\-click adds the component\.
- **A few more confirmations:** Varia now asks before you trust an SSIS folder, delete a blueprint, reset a stored sensitive parameter value, or reload an Agent job, alert, operator, proxy or credential with unsaved changes\. Double\-clicking Clear History no longer skips its question\.
- **Button order:** Cancel is now the last button in every dialog\. Several, mostly in SSIS, had it first\. If you close an SSIS editor or Options with unsaved changes, Keep Editing has the focus\.
- **Arrow keys in option groups:** Tab now stops once at a group of options, and the arrow keys move within it\. If a choice would save files, restart something or query a server, press Enter or Space to pick it\.
- **Other renamed commands:** View and Window both say Save, Load and Reset Window Layout\. Reset Engine Settings in SQL Formatting is named for what it does: it leaves your rules alone\. The job commands for comparing are now one, Compare Job, and Recycle in the Log File Viewer covers both the Agent and SQL Server logs\.
- **SSIS packages may run differently in the \.NET runner:** The runner now follows expressions that set whether a file is overwritten, where a Send Mail message comes from, and which paths are variables\. It ignored them before\.
- **SSIS output changed:** varia\-ssis\-run also prints when each task starts and finishes and the row count for each data flow path\. Decimals in a Data Viewer's JSON export are now numbers\.

### Fixes

- **Saving an SSIS package could overwrite someone else's changes:** If another program had changed the file, Varia replaced it without a word\. It now asks whether to overwrite, reload or cancel, and checks open packages when you come back to the window\.
- **Agent commands could reach the wrong job:** When a filter hid the selected job, or it was deleted on the server, the selection could move to another one\. Now the selection is cleared, and stays empty until you pick a job\.
- **Missing fields in two SSIS dialogs:** The variables in Clone Environment and the property overrides in Execute Package had collapsed and could not be seen\. Both are back\.
- **SSIS Data Viewers dropped rows:** Batches with thousands of narrow rows were lost\. They are now shown, and if rows ever can't be, the viewer and its exports say how many are missing\.

#### Workbench

- **Typing went to the wrong place:** After New Query, closing a tab with its X, or switching to SSIS Studio, the keyboard could stay on a tab or button\. It now goes to the query or tree you would expect\.
- **Query windows looked disabled:** Execute and other buttons in a query's own window were grayed out while the main window showed SSIS Studio\.
- **Wrong server in the status bar:** While you worked on a query in its own window, the main window's status bar showed that query's server\. It now shows the server of the query in the main window\.
- **Closing many unsaved queries:** You now get one list and check the queries to save, instead of a question for each\. Cancel keeps everything open\.
- **Panel sizes:** Side panels keep their size when you close, reopen or move them, including after a restart\.
- **Too many tabs to fit:** A count at the end of the strip lists the hidden tabs and marks the ones that are running, read\-only or unsaved\.
- **Dragging tabs:** You can drop a tab at the end of any strip, and Escape cancels the drag\.
- **Tab names:** Names no longer jump on the first run\. Disconnected tabs keep their environment and connection name\.
- **Tab style:** Inactive tabs are less faded: the default for Inactive tab opacity is now 90% instead of 74%\. SSIS Studio now uses the tab style you chose in Options\.
- **Title and status bars:** Items no longer slide around when you switch workspaces, run a query or get a notification\. At high zoom, the less important ones are hidden instead of making the page scroll\.
- **Notifications:** The bell is always there, and has a badge while notifications are hidden\. Notifications no longer cover the memory and IntelliSense popups\.
- **Running queries behind SSIS Studio:** The SQL Workbench tab shows when a query is running, and a dot once it finishes\.
- **Window layouts:** Load Window Layout opens on your saved layouts, and Save opens on the name\.

#### Connections

- **Connect cleared a saved connection's labels:** Typing the server and sign\-in of a saved connection now fills in its name, color, environment and read\-only setting\. A saved BigQuery project also brings its location and byte limit\.
- **Reconnect All left pages dead:** Activity Monitor, Query Store, Properties, Recent Deadlocks and others now work again after reconnecting\. Comparisons of two objects or two jobs, and the SSIS tabs you opened from a job step, still have to be reopened\.
- **A green dot while still connecting:** Servers show a gray ring until they are connected\.
- **Disconnecting looked like a crash:** After an ordinary disconnect, the next run said the backend had restarted\.
- **Disconnecting a folder:** You get one question listing every server and its query tabs\. Disconnect and Close Query Tabs now also closes tabs whose query it had to cancel\.
- **Connect window:** The fields no longer move as you type or as lists load\. Old errors go away, and an invalid Advanced value is explained whichever tab you are on\.

#### Query editor

- **Clicks that did nothing:** A click in the editor just after pasting, or while hints were updating, could leave the cursor where it was\. It now moves to where you clicked\.
- **Losing the cursor:** Dragging a divider, using the Plan menu, unlocking a tab and committing or rolling back all took the keyboard away from the query\. They no longer do\.
- **Knowing what Execute will run:** The query bar has a filled label when only part of the query will run\. If there is no room for it, Execute gets an amber ring\. With queries side by side, each one shows its own selection\.
- **Run time included the wait for your answer:** The clock now starts when the query is sent, not while a safety or cost question is open\.
- **Query bar buttons moved:** Selecting text, running, turning on a plan and opening a transaction no longer push them sideways\. In narrow windows, server and database names are the last to be shortened\.
- **Read\-only tabs:** Next blocked statement now says which statement you are on and how many there are\.
- **Status bar colors:** An error in your SQL no longer turns the IntelliSense status red, and a query without a connection no longer shows a green dot\.
- **Hovers and function help:** Function help near the top of the editor covered Execute, so it now opens below the line\. Ctrl\-hover \(⌘ on macOS\) showed two cards and now shows one\.

#### Results and output

- **Cut\-off numbers looked like smaller ones:** A number too wide for its column now ends in an ellipsis\.
- **Errors hidden below other messages:** When a query fails, the messages open at the first error\.
- **Wrong size for binary values:** Cell Preview counted the hex text\. It now shows the stored bytes\.
- **Slow Cell Preview:** Very long values now open without a pause\.
- **Switching to a tab with results:** You can type in the query sooner\.
- **Column headers jumped on every rerun:** They now start at the last run's widths if the columns are the same\. Widths you set yourself still reset\.
- **Results toolbar:** It stays put during a rerun and while you search, and a narrow pane still shows how the run ended\.
- **Side panels:** One click opens or closes them, even in a narrow pane, and closing one puts you back in the grid\. Column Profile opens on the column you were in\.
- **White space and Sort text by menus:** They can be used from the keyboard\.
- **Cell Preview:** Find no longer covers its own matches, and when Pretty is unavailable, its tooltip says why\.
- **Multi\-server queries:** Row totals now agree everywhere, and the status bar no longer says Ready during a run\. The query's tab has a small square for each of the first four servers, gray if the server has no color\.
- **Query History filters:** They fit beside Object Explorer\. The engine filter is now a list\.
- **Message colors:** Red is for errors and amber for warnings, nothing else\.

#### Execution plans

- **Go to XML stopped at the line:** It now goes to the operator, even when the whole plan is one line\.
- **More room for the plan:** The toolbar is one row, and notices no longer push the graph down\. The plan fits its pane until you pan or zoom\.
- **Operator properties:** Properties starts with the operator you selected instead of the statement\.
- **Deadlock colors:** Only the victim is red\. Waiting locks are amber\.

#### Object Explorer

- **Telling servers apart:** Long names are shortened in the middle, so you can still see which cluster node you are on\.
- **Group by Schema:** Turning it on or off keeps your open folders and your selection\.
- **Script warnings disappeared too soon:** If a script may be missing something, the warning stays until you dismiss it\.
- **Search Objects:** Results say which server they came from, and a column shows its table\. An invalid regular expression is reported once instead of several times\.
- **Clicks on the arrow or indent:** Right\-clicking a row's arrow opens the menu for that row, and clicking its indent selects it\.
- **Rename box:** Renaming a table hid its schema and moved the name\. The schema now stays in front of the box\.
- **The tree moved under the pointer:** This happened when you searched, lost a connection or picked servers for a multi\-server query\.
- **Filter Settings:** It says which date is missing and marks the field\.

#### Object dialogs and designers

- **Losing a form when the connection dropped:** New Login and Attach Databases now offer Reconnect and keep what you entered, except passwords\. If the connection dropped while OK was running, the dialog tells you it can't know whether the change went through\.
- **Finding the bad field:** In New Login and Login Properties, OK now takes you to the page and field that needs correcting\.
- **Attach Databases:** You can see each file's current path\. The server file picker no longer looks empty because its filter hid every file\.
- **Progress:** All steps are listed from the start, and long errors have room to be read\.
- **Restore Files and Filegroups:** It no longer opens with an error\.
- **Take Offline:** It no longer lists sessions that have already ended\.
- **Side by side comparisons:** If you choose Side by side, you get two columns at any width\. The end of a long script can be reached again\.
- **Table Designer:** Saving no longer pushes the columns down, and a notification tells you how it went\.

#### Monitoring

- **Query Store missed recent queries:** This happened when your computer's clock differed from the server's\. Time windows now use the server's clock\.
- **"Select a session first" with a session selected:** Details, Kill Process and the plan commands sometimes answered this in Activity Monitor when a new sample arrived\.
- **Stopped monitors looked alive:** They now show when they were last updated, and commands that can't work are turned off with a reason\.
- **Charts:** Axes use exact values in a single unit, and tooltips no longer cover the line\.
- **Query Store layout:** You can drag the dividers, and the tab names its server and database\.
- **Query Store plan changes:** The question before Remove Plan, or before any plan change in Production, now opens at the button with Cancel focused\.
- **Capture Buffer Pool Snapshot:** It asks in a dialog, because its buttons could end up out of view\.

#### SQL Server Agent

- **History blamed the wrong step:** If an earlier step failed, the last one was shown as the failure\.
- **Stale last run:** A job's header updates when the run ends, without a reload\. The outcome and duration are always from the same run\.
- **Missing SQL Server Agent menu items:** New › Alert and New › Operator on the SQL Server Agent node never appeared, and neither did Add Recommended Alerts on the Alerts folder\. They do now\. New › Alert needs SQL Server on Windows\.
- **Fleet Job Activity Monitor:** It has the same toolbar, menu and names as Job Activity Monitor\. Change Owner, Attach Schedule and Change Category open Job Activity Monitor for that server\. In Options, Max active servers is now Servers read at once, and Poll interval is Refresh every\.
- **Schedules tabs looked the same:** With two servers open, both tabs just said Schedules\. The tab now names its server, and so does Operators and Notifications\.
- **Grayed\-out job menu:** Right\-clicking a job sometimes opened a menu with almost every action disabled\. This also happened in BigQuery Job History\.
- **Selecting every job by accident:** Right\-clicking a column header or pressing Ctrl\+Space no longer does this in the job monitors\.
- **Deleting a step:** Pressing Enter again no longer deletes the next one, and the list stays where it is\. Undo is now in a notification\.
- **Focus after saving:** You stay where you were in the job\.
- **Long errors when saving:** They used to push the page down\. They are now shown in a notification, and Copy details gives you the full text\.
- **Flow view:** The step editor opens where you can see it, and the mouse wheel scrolls the page\.
- **Required fields:** New jobs, alerts and operators no longer open with errors for fields you haven't reached\.

#### SSIS Catalog

- **Failed runs counted as faster:** Comparing two executions now calls a duration faster or slower only if both runs finished that work\.
- **Double\-click in All Executions:** The first click moved the list, so the second one missed the run\. It now opens the run you clicked\.
- **Older run and Newer run:** The current run stays on the page, dimmed, until the next one loads\.
- **Old counts labeled Now:** After a disconnect, counts are dimmed and show their time\.
- **Execute Package:** The header says how many values are missing and takes you to them\.
- **Run history chart:** Short failed runs are now visible, and you can click anywhere in a column to open its run\.
- **Forms:** They open in the first field\. Enter submits and Escape closes\.

#### SSIS Studio

- **Stopped runs lost their numbers:** They keep their real row counts and times, and say so when totals are partial\.
- **Critical path:** On very long runs it covered only the first tasks\. It now covers the whole run\.
- **Wrong types in Data Viewers:** Column headers showed the wrong data types\. They now show the types the package uses\.
- **Portability warnings for the wrong target:** The badge, rating and list all use the execution target you picked, so a package that is ready no longer shows blockers\.
- **Missing task and component settings:** The property grid now lists the settings of Expression, File System, Send Mail and Execute Package tasks, and of components such as Sort and Merge Join\. If some settings can't be changed in Varia, the editor says so\.
- **First character lost:** Typing right after an editor window opened dropped the first letter\.
- **Send Mail and File System in the \.NET runner:** Send Mail left out attachments and priority, and a File System task that sets file attributes failed\. All three now work\.
- **Testing connections:** After you trusted a folder, its connections still said testing was blocked\. You can now test them right away\.
- **Wrong project password:** The Unlock dialog stopped taking keys after a wrong password\. You can now type the right one straight away\.
- **Panels showing another package:** Variables follows the active tab unless it has unsaved edits\. Properties and Column Lineage name their package if it isn't the one in front\.
- **Blank Semantic Diff:** It no longer goes blank when you switch tabs\.
- **Watching a run:** Package tabs show a spinner, and the output is grouped by task\. The output pane no longer covers the running task when it opens\.
- **Run bar:** Its buttons no longer move or disappear when a run starts or pauses\.
- **Things moving on the diagram:** Dropping an item on another one pushed the old one away, and collapsing a container moved its arrow out from under the pointer\. The arrow and the item underneath now stay where they are\.
- **Connection names:** Properties shows the connection's name instead of its ID\.
- **Expression Editor:** It lists your variables wherever you open it from, and accepts assignments\.
- **Small windows:** Save, Toolbox, Add Variable and More actions stay on screen\.
- **Start page:** It said the \.NET SDK and SSIS runtime were ready without checking\. It now says they weren't checked\.

#### Google BigQuery

- **Stopping Load into Memory looked like an error:** Messages opened over your results with a red error\. The results now stay in front, with a note in Messages\.
- **Cross\-Engine cost prompt:** The total includes every project in the run\.
- **Empty Job History:** It said there were no jobs before it had finished looking\.
- **Rows still loading looked empty:** They now show placeholders\.
- **Unset parameters:** They are marked Unset, and only the one that stops the run is red\.
- **Unneeded warnings:** Preview Rows no longer warns about a query option, and cost hints are amber only if a partition filter is missing\.
- **Queries on several projects:** The run dialog keeps its buttons and total cost on screen in a small window\.
- **Plans and job details:** A plan from Job History fills its tab, and the Slot Timeline has a legend\.

#### Options, palette and help

- **Command palette ran the wrong command:** Clicking an unavailable command moved the list, so a second click could hit another one\. It now stays put and says why the command is unavailable\. Commands you can run are listed before the ones you can't\.
- **Arrow keys in lists:** They work as soon as you open a job monitor, Query Store or a similar page\. You used to have to click first\.
- **Invalid settings:** Options tells you what is allowed when you leave the field\.
- **SQL Formatting profiles:** Editing a built\-in profile twice no longer leaves two with the same name\.
- **Options pages:** They open at the top, and the controls line up from page to page\. Enter in a text box now saves and closes on the Object Explorer and Editor Tab pages too\.
- **Getting Started:** Text sizes are more sensible, and settings mentioned in the text are links\.
- **Menu check marks:** A check mark now always means something is on\. Parse had one and now has its own icon\.

#### Across Varia

- **No icons after a restart:** This happened when Varia reopened straight into a job or another tab without an editor\.
- **Focus and high contrast:** The focus ring looks the same everywhere\. With a Windows contrast theme, you can now see which tabs, buttons and rows are selected\.
- **Comparison colors:** Added and removed lines use the same green and red in text and result comparisons, and themes can change them\.
- **Search boxes:** They all look alike and have a clear button\. Escape clears the text, and a second Escape closes the dialog or menu\.
- **Things moving on their own:** In many places, buttons and rows shifted when a message appeared or a list finished loading\. We fixed the ones we found\.
- **Smaller visual fixes:** Cut\-off text, uneven spacing, mismatched icons and colors, inconsistent date formats and missing borders have been cleaned up throughout\. Labels now use US spelling, such as Canceled and color\.

## [0.13.1] - 2026-12-17

Query hints stay in place as you move through SQL\. Align labels across tabbed lines, select columns with the keyboard, and keep type information visible after session settings and inline joins\.

### New and improved

- **Set alignment for all query hints:** Open Options → Text Editor → Query Hints → General to choose Alignment and Maximum alignment gap\. The Appearance page shares both settings\.

### Fixes

- **Line up labels on tabbed and wrapped SQL:** Put one output on each line\. Labels now align with tab or space indentation, including when Word Wrap is on and the labels fit\. A long expression can keep its label close while shorter lines line up\.
- **Keep the selection on the SQL:** On Windows, hold Ctrl\+Shift\+Alt and use the arrow keys to extend a rectangular selection\. On macOS, use Command\+Shift\+Option\. Hints no longer interrupt the selection\. The highlight leaves labels and their spacing clear\.
- **Move the caret without flashing labels:** Clicking or moving through a query keeps unchanged labels in place while the editor updates the actions available at the caret\.
- **Run a statement that reads a local table variable:** Execute Current Statement \(Ctrl\+Shift\+Enter on Windows\) targets the statement on the indented line under the caret\. In SQL Server, the preview and execution can include the table declaration and the INSERT … VALUES statements that supply its rows\. For more complex writes, select the SQL to run or execute the full batch\.
- **Keep hints after session settings:** SQL Server continues showing hints after SET STATISTICS TIME, IO ON and other common options\. Turning TIME and IO on before a query and off afterward in the same batch also preserves links to matching result grids\. BigQuery now follows explicit project and dataset settings for column hints and wildcard previews when it can verify the table\.
- **See known columns through more joins:** SQL Server recognizes named columns from inline VALUES rows in joins and wildcard previews\. SQL Server and BigQuery can still show known columns when a joined source contains fields of unknown type\.

## [0.13.0] - 2026-12-17

Check a query’s output columns before you run it\. SQL Server and BigQuery editors now show column types, trace values back to their sources and flag conversions that could lose data\. Review one statement or preview a common table expression from the editor\. Cost and safety prompts follow the query into its own window\.

### New and improved

#### Query hints

- **Read the output beside your SQL:** Pause after typing a SELECT in a single\-target tab to see inferred types, nullability and the column behind a numeric sort position\. Smart visibility is on by default\. The labels stay out of copied, saved and executed SQL\. Local analysis runs without submitting a query or requesting an estimate\.
- **Trace a column through a query:** Follow a value through aliases, common table expressions, temporary tables and wildcards\. Check which destination receives each INSERT value, compare columns across set operations and see how GoogleSQL matches columns by name\. Use Inspect Column Trace on the editor selection, even when Results has focus\.
- **Check joins and conversions:** See which foreign key matches a join and preview missing comparisons\. Read parameter names beside positional arguments\. Check which operand changes type and where a shorter length, different encoding or lower precision could change a value\.
- **Inspect a table or wildcard:** Preview the columns behind SELECT \* before expanding it\. Check column counts and schemas for temporary tables and common table expressions\. In BigQuery, follow nested fields through UNNEST\. In SQL Server, see index counts or use Describe Output Schema to request metadata for a supported SELECT after reviewing the destination\.
- **Choose what appears:** Use Inspect Query Hints from the Command Palette to see details, including labels that did not fit\. In Tools › Options › Text Editor › Query Hints, choose which hints appear automatically, set overrides by engine and adjust alignment, color, size and opacity\.

#### Query execution

- **Run one statement:** On a connected tab with one target, clear the selection and choose Show Query Hints Now from the Command Palette\. Choose Run this statement to review the SQL and destination\. By default, Varia offers simple reads that need no tables or functions\. Switching tabs or changing the connection cancels the approval\.
- **Preview a common table expression:** Place the caret in a supported definition, show query hints and choose Preview CTE at Caret\. The generated SELECT leaves out the statement that uses the CTE, even if that statement writes data\. Run preview replaces the source tab’s results with up to 100 rows by default\. Some definitions allow inspection only\.
- **Revisit a run:** See elapsed time and row counts beside the matching statement\. Jump to retained results, a saved Query History entry, a SQL Server execution plan or a BigQuery job\. For a single BigQuery job, check for execution stages\. Editing the statement clears its run links\.

#### BigQuery

- **Read estimates beside the statement:** See a bound parameter’s type beside a SELECT\. With dry\-run diagnostics on, see estimated bytes and cost at the US on\-demand rate for a matching query\. Changing a parameter’s type or value clears estimates and inline run links\.
- **Complete temporary table names:** Type a temporary table name with or without the \_SESSION qualifier to see suggestions from the current tab’s session\. After the next dataset listing, other editors on the same connection can suggest the names of short\-lived tables you create or alter in a query tab\.

### Changes to everyday use

- **Prompts follow the query:** BigQuery cost, safety and multi\-server Run Mode prompts open over the query editor that needs an answer, including in a separate window\. Other queries can ask at the same time\. A waiting tab shows a mark\. Choose Show on the notification to bring a hidden prompt forward\.
- **Clear stacked notifications:** When several notifications are open, choose Clear all beside the count to dismiss them together\. Repeated notices without actions can share a counter\. Notifications with action buttons stay separate\.
- **Less clutter in BigQuery search:** By default, Search Objects leaves out tables set to expire less than 24 hours after creation\. Object Explorer still lists them\. To include them in the next index, turn off Leave out short\-lived BigQuery tables in Tools › Options › SQL Server Object Explorer › Commands\.

### Fixes

#### Formatting

- **Format long GoogleSQL scripts:** Comments, blank lines and constructs such as PIVOT, MATCH\_RECOGNIZE, GRAPH\_TABLE and BigQuery ML clauses no longer cause otherwise valid statements to be skipped\. By default, Varia leaves a statement it cannot parse intact and formats the rest\.
- **Keep comments and selection boundaries intact:** GoogleSQL formatting respects first breaks, aligns comments in River layouts and keeps trailing comments with their items when commas move to the next line\. In both dialects, partial selections and surrounding blank lines are handled more consistently\.
- **Find a skipped statement:** Choose Go to statement on a warning to return to the skipped SQL in its editor\. The next completed format of the whole script updates or clears that warning and clears the editor’s last formatter error\. A format refused on a read\-only editor, or one that fails, leaves the warning as it is\.

#### Execution plans

- **Keep one plan per execution on SQL Server 2017:** When Include Actual Execution Plan and STATISTICS XML are both on, Varia recognizes matching plans even when SQL Server omits the statement type from the capture\. Running the same statement twice still gives you two plans\.

#### Object Explorer and monitoring

- **Reorder connections and find items by name:** Drop a connection below the last item in a folder or move a folder to the end of the list\. SSIS packages, SQL Server Agent proxy subsystems and BigQuery’s starred and session projects now appear in name order\.
- **Keep search results current:** A dropped or expired BigQuery object no longer counts as a failed background read\. Varia marks the dataset for a fresh listing\. Three missing objects in a row stop that pass\.
- **Identify SQL Server Agent jobs:** Activity Monitor keeps the Agent Job column populated when the computer is busy\.

### Things to know

- **BigQuery scan costs:** Inspecting a CTE preview sends no query\. Running a statement or preview from a hint requires a fresh verified estimate and can incur charges\. The row limit does not cap the bytes scanned\.
- **SQL Server index refresh:** Varia refreshes older SQL Server indexes once when you reconnect\. Hints use the updated column, collation, index and foreign key information\. Expand SELECT \* requires confirmed column visibility\.

## [0.12.0] - 2026-12-15

Keep results beside the query that produced them, run one statement at a time and preview formatting for T\-SQL and GoogleSQL\. Compare results across tabs, investigate slow queries in Query Store and follow Agent jobs and SSIS executions across servers\. On upgrade, Varia copies your work into a separate profile for 0\.12\.

### New and improved

- **Output follows each query:** Results, messages, execution plans and client statistics stay with their query, even in split editors and separate windows\. Place output below or to the right\. Press F6 to switch focus or Ctrl\+R \(⌘R on macOS\) to hide or show output\. The query bar flags new output while hidden\.

#### Query editor

- **Run the statement at the caret:** Press Ctrl\+Shift\+Enter \(⇧⌘Enter on macOS\) to run the current statement\. A selection takes precedence by default\. Hold Ctrl\+Shift \(⇧⌘ on macOS\) to preview the lines that will run, including relevant declarations and enclosing control flow\.
- **Format T\-SQL and GoogleSQL:** In Tools › Options › Text Editor › SQL Formatting, choose a profile or use Detect Style to pick up conventions from your SQL\. Adjust rules by dialect, compare the preview with the original and inspect the formatting report\. Profiles and defaults save immediately\. Apply in the footer saves pending settings\.
- **Choose a style for each project:** Format With Profile \(Ctrl\+K then F, or ⌘K then F\) lets you format once or set defaults by connection, BigQuery project or dialect\. Varia reads \.varia\-format\.json only from trusted folders\. You can also enable automatic formatting on save, paste or execution\.
- **Quick fixes at the cursor:** Use Quick Fix \(Ctrl\+\. or ⌘\. on macOS\) to expand SELECT \*, qualify columns, normalize aliases or format one statement\. Refresh Local Cache if suggestions miss a recent schema change\.
- **Read\-only tabs and environment prompts:** Lock a tab or open new tabs read\-only for a connection\. Choose which statements need confirmation in Safety & Guardrails\. By default, Production prompts for risky statements and Staging prompts for destructive schema changes\. Production prompts start on Cancel\.
- **Open transaction reminders:** Use the TXN indicator to inspect, commit or roll back an open transaction\. You can set an idle reminder\. Closing a locked tab offers Roll Back or Cancel\. Unlock the tab to commit\.
- **Search previous queries:** Enable Query History to search SQL by text, server, environment or outcome\. Pin an entry, insert it or compare it with the active query\. History is encrypted on disk when OS encryption is available\. Otherwise it lasts only for the session\.

#### Workbench

- **Compare object definitions across servers:** Choose Compare With in Object Explorer or Search Objects\. Start with same\-name matches, view differences side by side or inline, copy a diff or open either definition in a query\. BigQuery table and external table definitions can incur a charge after a free estimate\. Your cost prompts and byte cap apply\.
- **Organize connections and favorite objects:** Group saved connections into folders and optionally show them in Object Explorer\. Connect or disconnect a whole folder\. Pin up to 64 objects per server and drag favorites into the editor\.
- **Spot the active tab:** Distinct icons identify SQL Server, BigQuery and cross\-engine tabs\. Preview active\-tab styles in Tab Studio and choose an accent, connection color or custom color\.

#### Results

- **Compare results across tabs:** Compare two open results or pin a complete in\-memory result before rerunning a query\. Up to eight baselines share a quarter of the result memory budget\. Release them from the Memory menu\. Restarting the backend clears them\.
- **Find and freeze columns:** Use Columns to search by name or type, jump to a column, reorder fields or hide them\. Freeze up to eight leading columns within 60% of the grid width\. Copy and selection summaries omit hidden columns\. Save Results As includes them\.
- **Summarize and copy a selection:** Select several cells and click a count, sum, average, minimum or maximum to copy it\. Copy Special creates INSERT statements and Markdown tables\. From one column, copy an SQL IN list with or without duplicates\. IN lists omit NULLs\.
- **Export a workbook:** Save an in\-memory result as an Excel workbook or export up to 64 result sets from one run as separate sheets\. Each sheet keeps its sort, filters and transposed view\. Varia reports when a sheet reaches Excel’s row or column limit\.

#### Google BigQuery

- **Supply query parameters:** Bind named @parameters or positional question marks to 12 supported scalar types and arrays, including empty strings and explicit NULLs\. Use one style and up to 128 parameters per execution\. Run Selection checks only the selected SQL and reveals the first missing or invalid value\.
- **Check costs before and after a run:** Hints use cached metadata to flag missing partition filters, wide SELECT \* queries and filters that skip leading clustering columns\. Today’s Spend shows billed bytes and estimated on\-demand cost for this session\. It resets at local midnight or on reload and excludes historical jobs and background indexing\.
- **Inspect job stages and slot usage:** From Execution plan or BigQuery Job History, inspect reported stages, skew, spill and waits\. Navigate the slot timeline by keyboard or choose a statement in a script\. Cache hits may have no stages\.
- **Save the full result to a table:** Save Results to BigQuery Table copies the complete unexpired result to a table in the same location without rerunning the query\. Confirm overwrites and type the full destination on Production\.
- **Review data at an earlier time:** From Object Explorer, prepare a point\-in\-time query or a restore or clone script within the dataset’s time\-travel window, up to seven days\. Review the SQL before running it\.
- **Profile a windowed result:** Column Profile offers a free estimate for up to 32 columns\. Approve the byte limit to run a billable query against the full result\. The summary separates scanned and billed bytes\.

#### SQL Server

- **Find regressions in Query Store:** See which queries slowed down or used the most resources\. Compare plans, open SQL or review the script to force, unforce or remove a plan\. Query Store is available on SQL Server 2016 and later, Azure SQL Database and Azure SQL Managed Instance\.
- **Revisit execution plans:** Window › Plan History retains snapshots after you close a query until the window closes or reloads\. Compare snapshots or inspect their XML\. Open missing\-index suggestions as scripts for review without creating an index\.
- **Investigate a busy server:** Open live or cached plans directly from Activity Monitor\. Live plans depend on server profiling support\. The TempDB & Memory pane shows space and memory use on supported servers\. A buffer pool snapshot runs once, only when you confirm it\.
- **Trace a deadlock:** Open a saved \.xdl file or choose View Recent Deadlocks on SQL Server or Azure SQL Managed Instance\. Select a process or resource to follow the blocking cycle in the graph\. The event list moves above the graph in narrow panes\.
- **Read logs together:** Open SQL Server Logs under Management in Object Explorer\. Choose SQL Server and Agent logs to read events in time order, or check Job History with the same filters\. On SQL Server you can also start a new error log\.

#### SQL Server Agent

- **Manage jobs across servers:** View › Fleet Job Activity Monitor shows jobs from multiple servers in one grid\. Filter by server or start, stop, enable or disable jobs in bulk\. Each start reports its own outcome\. You can cancel the remaining requests\.
- **Compare runs and troubleshoot steps:** Compare recorded runs, success rates, durations and time spent in each step\. For an SSIS step, choose a catalog server to inspect a possible execution and its messages\. Verify the match before relying on it\.
- **Copy or update a job:** Compare steps, schedules and notifications across servers\. Review destination checks for missing databases, proxies and packages before saving\. Copies start disabled\. Updates preserve the destination’s owner, schedules and enabled state\.
- **Suspend jobs for maintenance:** Suspend Jobs records which jobs were enabled before disabling them\. Review subsequent changes and restore only jobs that were enabled then and remain disabled\.

#### Integration Services

- **Manage SSISDB environments:** Create folders, edit variables and bind project or package parameters to defaults, literals or environment variables\. When cloning an environment, re\-enter or skip sensitive values\. On\-premises SSISDB changes require Windows authentication\.
- **Reuse package settings:** Save parameter and property overrides as presets in Execute Package\. Re\-enter omitted secrets when you load a preset\. The tab closes once the server confirms the start\.
- **Follow jobs and package executions:** The Watching menu brings Agent jobs and SSIS executions together by connection\. Preview tasks and messages in All Executions or open runs in separate tabs with independent filters\. Closing a tab or dismissing a watch leaves the server run active\.
- **Compare executions and open the matching task:** Compare SSISDB runs by parameter source, task duration and data flow row count\. Open the matching task in SSIS Studio to see its heat map and timeline\. Sensitive values stay hidden\.

### Changes to everyday use

- **A separate workbench profile:** On first launch, 0\.12 copies your saved connections, encrypted SQL passwords, settings, open queries, BigQuery job records and recovery files into a separate profile\. Later changes stay with the version that made them\. Save SQL to a file to move it between versions\. To forget a password in both versions, remove it in each one\.
- **Restoring a saved layout:** Varia removes the old independently docked query output panels when it upgrades a layout\. Move a query to another window to take its output with it\. Messages, Client Statistics and Cell Preview remember the view you left when you switch queries\.
- **Switching workspaces:** Visible monitoring views can keep refreshing while you work in SSIS Studio\. Hidden result grids pause automatic reads and drawing while their queries continue\. Returning to a pivot brings it up to date with the latest filters\.
- **Review a start before retrying:** Varia guards against duplicate starts\. If a reply is lost, use Review starts for Agent jobs\. In Execute Package, use Check execution when you have an execution number or Check Operations otherwise\. A definite refusal leaves your settings editable\.

### Fixes

#### Workbench

- **Window and tab layout:** Moving the caret or focusing a control no longer slides the workspace out of view\. Query editors and plan XML fit their tabs after a switch\. Options keeps at least 800 × 560 pixels, and Workspace layouts and Go To Line use the same header and footer spacing\.
- **Controls in narrow windows:** Formatting rules wrap and the preview stays readable\. The profile picker reveals the active row even in a small editor window\. Query History, Query Store and Deadlocks keep toolbar commands reachable\. BigQuery keeps the execution target in view\.
- **Themes, bookmarks and history:** Custom theme actions work from Options\. The Quick Fix lightbulb leaves bookmarks clear\. Insert at Caret checks that you are still editing the same query and inserts a history entry only once\.

#### Queries and results

- **Actions follow the intended query:** Execute Current Statement checks for changes to the query and its target while preparing a run\. A delayed Stop or Copy action can no longer affect a newer run\. Query Store’s script preview follows the selected plan and its forced state\.
- **Large results and search:** Concurrent grids share read time and keep the last row and column in view when you return\. Sorting, filtering, comparing results and building completion lists use less temporary memory\. BigQuery search can save a changed dataset again after recovering a damaged index\.
- **Execution plans under load:** Opening several plans queues extra work\. When memory fills, visible plans take priority\. Live Plan now refreshes changed literals even on operators with many counters\.

#### Agent and Integration Services

- **Confirmations and saved layouts:** Job confirmations stay readable over the grid\. SSIS Studio start cards fit the available pane, execution links keep package details together, and a saved Variables tab stays in front when it shares a window with Search\.
- **Data Viewer and local execution:** Sorting and exporting 64\-bit integers preserves their exact order\. In the local \.NET runner, Merge inputs wait for buffer space\. Grouped MIN and MAX account for retained text and binary data when deciding to spill to disk, except when combined with SUM or AVG\.

### Things to know

- **Preview versus Apply to query:** The preview covers the first 500 lines or 32 KB, whichever comes first\. Lint\-only mode checks formatting in the editor without changing the text\. Choosing Apply to query in Formatter Studio explicitly formats the full active query, even in lint\-only mode\.
- **Read\-only in Multi\-Server queries:** For a query on one engine, any enabled target with a read\-only default locks the whole tab until you choose otherwise\. Cross\-engine queries always require read\-only SQL\.
- **BigQuery parameter values:** Values stay in memory for the current tab\. Changing projects or closing the tab clears them\. Recovery files and Query History omit the bound values, so you’ll need to supply them again after restoring a query\.
- **Windowed BigQuery results:** Load the result into memory before comparing it, pinning it as a baseline or exporting it to Excel\. You can save it directly as CSV, TSV or JSON\.

## [0.11.2] - 2026-12-09

Varia is now MIT licensed\. SSIS Studio gains a docked Properties pane, inline rename, native Script Task and Script Component editors, multiple solutions with colored tabs and Favorites, resizable panels and toolbars that fold into a More actions menu; Enter accepts IntelliSense suggestions; notices become toasts; and fixes for WinForms editors, custom x64 extensions, large nested packages and UI alignment\.

### New and improved

#### SSIS Studio

- **Properties pane and docked Column Lineage:** A docked Properties pane \(F4 or Alt\+Enter, Window › Properties, or Properties on context menus\) shows whatever is selected in Solution Explorer or on the Control Flow, Data Flow and Event Handlers canvases: projects, packages, tasks, containers, precedence constraints, event handlers, Data Flow components and paths, and connection managers\. It has an object picker, Pin, Categorized and A–Z views, search, All, Modified and fx filters, Reset, inline expressions and a description box\. Editing several selected objects is one undo step; open packages update live with Undo, Redo and Ctrl\+S, and closed \.dtsx, \.dtproj and \.conmgr files get explicit Save and Revert\. Column Lineage docks beside it on Data Flow, and both can be moved or popped out\.
- **Inline rename and a floating selection bar:** F2 renames tasks, containers, event handler executables and Data Flow components directly on the canvas, with live checks for duplicate names\. Selection actions float at the top of the canvas, so selecting a node no longer moves the canvas, and double\-clicking an unselected node opens its editor\.
- **Script Task and Script Component editors:** Script Tasks get a native editor for script and source, read\-only and read\-write variables, NuGet and shared library references, and property expressions\. Data Flow Script Components ask for their role \(source, transformation or destination\) when first dropped and edit input columns, inputs and outputs, connections and references\. Edit Script… \(F7\), Link Shared Script… and Promote to Shared Script… are on the selection bar and context menu, in project and standalone packages\.
- **C\# Script Editor files, packages and libraries:** The C\# Script Editor sidebar adds files, NuGet packages \(added offline, verified in Trusted Mode\) and shared libraries, and offers Task or Component Settings…, Sync Wrappers and Promote…, keeping unsaved edits when the language service reloads\. Blueprints keep a script's packages, libraries and settings when exported and instantiated\.
- **Workbench tabs, several solutions and Favorites:** SSIS Studio uses the same tabs and layout as SQL Workbench: pinned tabs, split editor groups, popout windows, and Reset, Save and Load Layout\. Up to 12 solutions, projects or standalone packages can be open at once, each with its own color and alias in Solution Explorer, and a Favorites band keeps items close at hand\. Hot exit restores them all, with split and pinned tabs\.
- **Resizable panels:** SSIS Studio's docks, trays, drawers and side rails \(Output, Problems and Timeline, Live Data Viewers, Connection Managers, the toolboxes, Column Lineage, the Script Editor panes, Semantic Diff and more\), and SQL Server Agent's Job Steps Flow side panel, can be resized by dragging or with the keyboard\. Double\-click resets one, and sizes are kept across tabs and restarts\.
- **Toolbars fold into More actions:** When the package designer toolbar, run bar, Variables, Environment Matrix or Event Handlers toolbar is too narrow, its secondary buttons fold into a More actions menu instead of running off the edge\. Folded toggles show their state, and counts such as Problems show in the menu\.
- **Faster cross\-platform SSIS runtime:** The built\-in \.NET SSIS runtime and the varia\-ssis\-run command line start faster and run Data Flows faster, with quicker Derived Column, Conditional Split, Lookup, Aggregate, Sort and Flat File paths, memory\-aware spill limits, and ordered bulk loads for clustered and partitioned tables\.
- **User\-key protected packages in RDS RemoteApp:** Packages protected with EncryptSensitiveWithUserKey or EncryptAllWithUserKey can open native WinForms editors through a verified Windows Server RDS RemoteApp host, which runs in your own Windows session\. Automatic remote editing prefers that host when it is available, saves keep the package's protection, and a key mismatch gives a clear error\.

#### Query editor

- **Enter accepts IntelliSense suggestions:** Enter accepts the highlighted suggestion in SQL and BigQuery editors, as Tab does\. In a list that opened as you type, Enter still starts a new line when accepting would replace a word you typed in full, a suggestion does not start with your word, or you are typing a new name such as an alias; a list opened with Ctrl\+Space always accepts\. Lists also follow the statement more closely, such as only a column's options after its type, a MERGE's actions after THEN, and nothing where only a name goes\. Tools › Options › Text Editor › Monaco Advanced › Accept IntelliSense suggestion on Enter can make Enter always accept or never accept\.
- **Keyword lists for more statements:** IntelliSense lists a statement's own words where it listed functions or nothing: object kinds after CREATE, collations after COLLATE, ALTER DATABASE SET options, KILL, DBCC commands and options, ALTER AUTHORIZATION, ALTER LOGIN, CREATE USER FOR LOGIN, WITH GRANT OPTION, cursor FOR UPDATE and server permissions\. In BigQuery, DROP, ALTER TABLE ADD, ALTER VIEW ALTER COLUMN and a window's ORDER BY list their words\.

### Changes to everyday use

- **MIT License:** Varia SQL Manager is licensed under the MIT License\. Every package includes the license and third\-party notices, which Help › About Varia and the command palette \(View License, View Third\-Party Notices\) open\. The Windows installer shows a license page before you choose how to install; silent installs are unchanged\.
- **Notices no longer move what you are working on:** File, layout, theme, backend restart, query size and SSIS notices appear as floating toasts instead of banners that push the editor, grid or canvas down, and lasting conditions such as Restricted Mode show as status chips with a popover\. A notification bell in the status bar keeps recent notices\.
- **Settings and messages describe features on their own terms:** Options no longer marks rows with a Varia pill or Not in SSMS notes, and settings, dialogs, gestures, SQL Server Agent, SSIS and Getting Started text no longer compare behavior with SSMS\.

### Fixes

#### Workbench

- **Alignment and fit across the interface:** Dialog window buttons fill their whole area on hover, the title bar's bottom border runs under the window buttons, and SSIS status chips, pills, tree tags and portability badges center their text\. The New/Rename Package, Delete Package/Connection Manager and project encryption password dialogs match the other SSIS dialogs\. Text fields and the plan's Statement list end clipped text with an ellipsis, the Options description shows three lines, property\-grid Options pages match the others, and About shows Copy Version Details\. The Execution Target menu wraps instead of scrolling sideways, splitters between stacked results and in Table Designer draw as a thin line until hovered, and plan operators stand out from the canvas in the Light theme\. Activity Monitor tiles and SSIS Start page cards line up, and the Shortcuts Source column is centered in its row\.
- **Sharp window icons on Windows:** Main, popout and dialog windows on Windows use a high\-resolution icon in the taskbar and title bar instead of a blurry small one\.

#### SSIS Studio

- **Native WinForms editors with SSMS or Visual Studio:** Native WinForms task editors such as Execute SQL now load from an installed 64\-bit SSMS 21 or later or Visual Studio 2022 or later, instead of failing with Could not load native WinForms editor UI type, and load errors explain what is missing\. On Windows 11, editor windows open over Varia rather than off screen, and Bring Dialog to Front works\.
- **Packages with custom 64\-bit extensions:** Packages that use third\-party 64\-bit tasks, components, connection managers or enumerators run and validate instead of failing with Could not load assembly\. The leftover 32\-bit runtime options are removed; SSIS Studio runs SSIS as 64\-bit only\.
- **Large, deeply nested packages:** Packages with deeply nested containers, long layout keys or long XML attributes open and save on Windows, macOS and Linux instead of failing with a SQL connection message\. SSIS errors now say what failed, Help › Copy Diagnostics records them without secrets, and package and Data Flow load errors offer Retry and Copy Diagnostics\.

## [0.11.1] - 2026-12-07

Fixes for 0\.11\.0 auto\-updater redirect checks and Windows taskbar icons; SSIS Studio Solution Explorer alphabetical sorting, full package and folder context menus, designer keyboard shortcuts, faster large\-project loading, SSDT layout translation, WinForms UserKey forwarding, Boolean \(\-1\) execution, and PR diff containment; Search Objects option to ignore module declarations in definition searches; and split\-pane Find close\-button hover stability\.

### New and improved

#### SSIS Studio

- **Lexicographical Solution Explorer ordering:** Projects, packages, connection managers, externalized scripts, \.varia layouts, shared scripts, and blueprints now display in natural case\-insensitive alphabetical order across Solution Explorer, the Start overview, and Semantic Diff while keeping \.sln and \.dtproj file write order untouched for clean Git diffs\.
- **Full Solution Explorer context menus and package CRUD:** Added right\-click menus on the SSIS Packages folder \(New SSIS Package…, Add Existing Package…, Import from SSISDB / \.ispac…, Refresh, Compare with Git HEAD / Branch / PR…, Expand / Collapse\), Connection Managers and Blueprints folders, and individual package, connection, and Project\.params nodes \(Open, Variables, Rename…, Duplicate, Delete… with confirmation, Set as Entry Point, Edit…, Test Connection, Open in SQL Workbench, Find All References\)\.
- **Package designer keyboard shortcuts and SSIS Canvas scope:** Hooked up Ctrl\+Z / Ctrl\+Y / Ctrl\+Shift\+Z \(⌘Z / ⌘⇧Z on macOS\) Undo/Redo on Control Flow, Data Flow, and Event Handlers canvases, fixed Edit menu routing and Ctrl\+S saving across sub\-tabs and text inputs, and added Enter \(Edit\), Escape \(cancel drag/connect or clear selection\), F5 / Shift\+F5 \(Run / Stop\), Ctrl\+Alt\+0 \(Reset Zoom 100%\), Arrow / Shift\+Arrow nudging, and a dedicated SSIS Canvas shortcut scope\.
- **Wide\-screen parameter and variable editor widths:** Replaced fixed narrow inputs in Project\.params and Package Variables with proportional column layouts and full\-width fluid inputs so long names, design values, expressions, and previews remain readable on wide displays\.

#### Search Objects

- **Ignore object declaration in definition searches:** Added an Ignore object declaration option \(on by default when searching definitions\) in Search Objects and Object Explorer's Search options so searching definitions skips each T\-SQL module's own CREATE \[OR ALTER\] or ALTER object header name across both hot and cold searches while keeping body references, comments, triggers' ON targets, parameters, and explicit CREATE queries searchable\.

### Fixes

#### Workbench

- **Auto\-updater redirect checks and startup checks:** Fixed UPDATE\_UNKNOWN \(Detail: Error\) when checking for updates on 0\.11\.0 caused by passing redirect: 'manual' to Electron's session\.fetch; update requests now follow redirects while enforcing HTTPS\-only hops via webRequest\.onBeforeRequest, preserve safe non\-path error codes and names in error details, and keep automatic startup checks wired across settings loads\.
- **Windows taskbar and window icons:** Packaged and development Windows builds now pass Varia's multi\-size icon\.ico to main, popout, and dialog BrowserWindow instances, set Windows AppUserModelID \(com\.varia\.sqlmanager\) to match installer shortcuts, explicitly configure NSIS installer and uninstaller icons, and notify Windows Shell to refresh cached icons after staged updates\.

#### Query editor

- **Split\-pane Find and Replace close button hover flicker:** Prevented compact Monaco widget tooltips from wrapping onto multiple lines over the Find and Replace Close button or intercepting pointer clicks in side\-by\-side split editors\.

#### SSIS Studio

- **SSIS Studio native WinForms and local Windows UserKey forwarding:** Fixed unencrypted DontSaveSensitive packages falsely reporting "Encrypted or sensitive package requires an unlocked password before refreshing metadata" when opening native WinForms editors, forwarded unlocked project passwords across local and remote WinForms, validation, execution, and metadata refresh, enabled local Windows Varia\.SsisHost DPAPI UserKey \(EncryptSensitiveWithUserKey / EncryptAllWithUserKey\) forwarding with no\-downgrade round\-trip protection and clear DPAPI decryption errors, and corrected operation\-specific error messages\.
- **SSDT package layout translation:** Fixed nested SSDT DesignTimeProperties coordinate translation \(two\-pass ancestor \(X, Y \+ HeaderHeight\) accumulation for arbitrarily nested containers, child\-before\-parent order, GroupLayout, Event Handlers, collapsed PanelSize, container\-scoped annotations, and non\-CDATA XML\), case\-insensitive layout matching, gentle intra\-scope de\-overlap for compact SSDT cards, and vertical top\-to\-bottom Data Flow edge routing\.
- **SSIS project execution with Boolean \(\-1\) and US\-culture DateTime parameters:** Fixed "The string '\-1' is not a valid boolean value" when running or validating packages in project mode by normalizing COM/SSDT Boolean \(\-1/1/True → true, 0/False → false\) and DateTime parameter values in @Project\.manifest and Project\.params, and accepting \-1 booleans across all SSIS XML and override parsers\.
- **Fast large\-project SSIS loading and non\-blocking Hot\-Exit reopen:** Opening or reopening large SSIS solutions now scans \.dtsx headers and connection managers in parallel with a hardened single\-pass streaming XML reader \(skipping heavy pipeline and DesignTimeProperties subtrees until a package is opened\), batch\-registers workspace handles in Electron Main, eliminates duplicate post\-open refreshes, and defers Hot\-Exit restoration until after first paint with an inline Restoring… status indicator in Solution Explorer and the Start Page\.
- **SSIS Semantic / PR Diff containment and Close controls:** Hardened inactive workspace layers and Dockview panel overlays so an open Semantic / PR Diff view no longer stays visible over other SSIS Studio tabs or SQL Workbench after switching workspaces \(Ctrl\+Shift\+W\), and added a dedicated closeable tab header plus an explicit Close button in the diff header\.

### Things to know

- **SSIS Studio Workspace Trust and platform runtimes:** Newly opened SSIS folders start in Restricted Mode until explicitly trusted; building scripts, testing connections, refreshing metadata, building \.ispac packages, deploying, and executing packages require Trusted Mode\. Native ManagedDTS execution, WinForms component editors, and local Installed Extensions discovery require Windows with SQL Server Integration Services 2019–2025 \(or a paired opt\-in Remote Windows Execution Host on macOS, Linux, or SSIS\-less Windows workstations\); the built\-in cross\-platform \.NET runtime runs supported packages directly on all platforms\.
- **Apple silicon only on macOS:** Varia for macOS ships for Apple silicon only\. A copy on an Intel Mac still says when a release is out but finds nothing to install for it\.
- **BigQuery bills its queries:** Metadata, previews, dry runs and reading results are free, but queries and scripts are billed by Google\. Varia estimates each one before it runs and asks above your cost threshold; an estimate can be low for scripts and external tables\.
- **Saved search indexes on older Linux:** Saving Search Objects indexes needs glibc 2\.34 or later; on older systems such as RHEL 8 indexes are not saved between sessions\.
- **Unsigned builds:** Builds remain unsigned, and macOS builds are not notarized\. Your operating system may ask you to confirm that you trust the application\.

## [0.11.0] - 2026-12-07

SSIS Studio for cross\-platform SSIS authoring, packaging, deployment and local, \.NET, remote Windows and hybrid execution; proxy settings and Linux \.deb packaging; virtualized Monaco Messages and T\-SQL syntax parsing; execution plan cost percentages and retained canvas geometry; Table Designer hot exit; expired password changes and Reconnect All; and a broad reliability and performance pass across the workbench\.

### New and improved

#### SSIS Studio

- **Dedicated SSIS Studio workspace with lossless switching:** Switch between SQL Workbench and SSIS Studio from the title bar \(or Ctrl\+Shift\+W / ⌘⇧W\) while keeping all live SQL connections, query tabs, in\-memory result grids, popped\-out windows, and SSISDB monitors intact\.
- **Multi\-project Solution Explorer, Workspace Trust and OS\-encrypted Vault:** Open \.sln, \.slnx, \.dtproj, and standalone \.dtsx files with per\-project Load/Unload and Startup Project selection\. Password\-protected projects \(3DES\-CBC and AES\-256\-CBC\) auto\-unlock silently from your OS credential store or stay inline in a non\-blocking Locked state; newly opened folders default to Restricted Mode until explicitly trusted\.
- **Clean Git Mode and PixiJS Visual Designers:** Canonical deterministic \.dtsx XML with \.varia/\*\.varia\.json layout sidecars keeps Git diffs clean without breaking mixed\-team SSDT diagrams\. Hardware\-accelerated PixiJS Control Flow, Data Flow, Event Handlers, and interactive upstream/downstream Column Lineage tracing highlight renames, expressions, type casts, error branches, and broken lineage diagnostics\.
- **Dynamic Installed Extensions Toolbox discovery and runtime component icons \(Windows\):** Both Control Flow and Data Flow Toolboxes dynamically discover installed 3rd\-party SSIS tasks and pipeline components via Varia\.SsisHost ManagedDTS in Trusted Mode \(verified live against SQL Server 2025 Feature Pack for Azure\), extracting component\-registered icons strictly at runtime in memory into the Toolboxes, PixiJS canvases, and Connection Managers with seamless fallback to Varia's generic Calm Pro icons, drag\-and\-drop or click insertion, per\-band session caching, and zero\-MB standby idle behavior\.
- **Native Calm Pro editors in maximizable OS dialog windows:** Dedicated editors for Execute SQL \(with full Tools › Options › Text Editor › Monaco Advanced settings and live SQL Indexer IntelliSense\), Derived Column, Lookup, Conditional Split, OLE DB, Flat File, Loops, Precedence Constraints, Connection Managers, Expression Editor, Build & Deploy, and Import open in resizable, maximizable OS windows—plus Windows WinForms IDtsTaskUI / IDtsComponentUI hosting with non\-blocking recovery controls\.
- **Project parameters, scoped variables and live Expression Editor:** Edit Project\.params with write\-only sensitive masking, scoped Package Variables, and live keystroke SSIS expression evaluation with interactive Test Overrides and a 3\-column reference picker\.
- **Externalized C\# scripts with isolated Roslyn and Tier B \.NET 11 Proxy:** Edit Script Task and Script Component C\# files inline in Monaco with live diagnostics, completion, hover, and cross\-project Go to Definition from the isolated Varia\.Ssis\.ScriptLangHost sidecar\. Build Tier A \(net472, zero\-GAC embedded AssemblyResolve\) or opt\-in Tier B \(\.NET 11 out\-of\-process proxy over a CurrentUser\-DACL Named Pipe with Windows Job Object lifecycle, 10,000\-row batching, and framework\-dependent or Self\-Contained win\-x64 publish\) without Visual Studio or VSTA\.
- **Cross\-platform \.ispac build, Pre\-Deploy Diff, SSISDB Deploy/Import and Windows Local Run:** Build deterministic \.ispac archives and Package Deployment bundles into bin/ without dirtying source \.dtsx files, choose targets via live SSISDB folder/project pickers with Browse Catalog and cross\-folder duplicate warnings, inspect Pre\-Deploy Diff, enforce Error 27123 Windows Auth preflight, stream deploys and imports directly to/from SSISDB, and run packages \(full, container, or Ctrl\+Click subset\) locally on Windows via Varia\.SsisHost with live row counts and Pause\-at\-Start PID debugger attach\.
- **Linked Shared Scripts, Binding Contracts, Solution Library and Cross\-Project Blueprints:** Share Script Tasks and Data Flow Script Components across packages and projects from shared\-scripts/ with static binding contracts \(\[SsisInput\], \[SsisOutput\], \[InputColumn\], \[OutputColumn\]\), live reference counts, one\-click Detach to Local Copy, and memoized \.ispac builds\. Drag shared scripts \(Link vs\. Shift\-drag Copy\) and secret\-stripped Control Flow / Data Flow Blueprints \(blueprints/\) from the Solution Library Toolbox into standard \.dtsx XML with deterministic DTSID/RefId/lineageId expansion, backed by an opt\-in live cross\-project script matrix harness \(VARIA\_TEST\_SSIS\_MATRIX=1\)\.
- **One\-Click Downstream Schema Propagation:** After explicit Refresh Metadata in Data Flow, review and propagate downstream lineageId schema changes across Pass\-Through, Union All, Merge Join, Aggregate, Data Conversion, Lookup, Script Component, and Destination hops as a single undoable transaction without prematurely writing to disk\.
- **Interactive Live Data Viewers on Varia's GridView \(Windows\):** Attach live Data Viewers to Data Flow paths during Local Run via zero\-GAC in\-memory XML tap splicing, streaming wire\-zeroed bounded row buffers \(up to 512 columns / 50,000 rows\) into GridView with deadlock\-free Pause/Resume/Step/Detach controls, sorting, filtering, in\-grid Find \(Ctrl\+F\), Transpose, and Main\-process CSV/TSV/JSON export\.
- **Solution\-Wide Impact Analysis and Find All References:** Search SQL, expressions, parameters, variables, connections, components, and C\# scripts across the entire solution with Ctrl\+Shift\+F, trace usages with Shift\+F12, or find SSIS symbols from Windows Ctrl\+Q Quick Search—using a cached snapshot, NonBacktracking regex timeouts, and strict secret redaction\.
- **Multi\-Server Live SSISDB Environment Matrix:** Compare local Project\.params and package parameters side by side against live SSISDB Environments across multiple servers \(SQL\-DEV \| SQL\-QA \| SQL\-PROD\) without reading sensitive values, generating sql\_variant\-typed T\-SQL sync scripts in SQL Workbench or applying directly in Trusted Mode\.
- **Semantic SSIS Git and Pull Request Diff:** Inspect 4\-layer semantic diffs across \.dtsx, \.dtproj, Project\.params, \.conmgr, and \.cs files with PixiJS Control Flow / Data Flow diff overlays, Monaco Diff with smart language detection \(sql, googlesql, csharp, json, xml\) and override pills, unconditional secret redaction, optional \.varia/component\-hints\.json, zero plaintext temp files, Working Tree / Branch vs\. Branch / verified GitHub & GitHub Enterprise PR Link modes, and offline Local File diff\.
- **Execution Performance Heat Map and Parallel Container Gantt Timeline:** Overlay coalesce\-safe sub\-50 ms Local Run timings or imported historical SSISDB executions onto Control Flow and Data Flow canvases as a Heat Map paired with a hierarchical parallel container Gantt timeline showing critical path, peak parallelism, throughput, baseline regression deltas, and click\-to\-pan navigation\.
- **Offline Best\-Practices Linter and On\-Demand Validate Package:** Catch 12 static SSIS anti\-patterns \(SSIS001–SSIS012, configurable via \.varia/linter\.json\) offline even in Restricted Mode, and trigger explicit on\-demand Windows COM Executable\.Validate \(project and standalone modes\) inside a unified Problems tab with click\-to\-jump navigation\.
- **Dynamic Portability Analyzer \(PORT000–PORT017\), Unified RunBar Split\-Pill and 1\-Click Tier A → Tier B Migration:** Open and edit any \.dtsx package losslessly on Windows, macOS, and Linux—even when Windows\-only custom components are present—with instant static and PEReader IL portability feedback in the Portability Drawer, a unified single\-row Run Bar Target \| Portability split\-pill, and a Roslyn\-powered 1\-click Tier A \(net472\) → Tier B \(\.NET 11\) script migration preview in Monaco Diff\.
- **Cross\-Platform \.NET SSIS Runtime \(Varia\.Ssis\.Engine\) and Headless varia\-ssis\-run CLI:** Execute SSIS Control Flow DAGs, containers, Event Handlers, upgraded SSIS expressions \(=, \#\{LineageId\}, SqlDecimal, Windows\-1252 DT\_STR\), TSql160Parser\-rewritten Execute SQL with transparent MSOLEDBSQL → Microsoft\.Data\.SqlClient translation, columnar Data Flow pipelines with AES\-256\-GCM encrypted Sort/Aggregate spill buffers, in\-process Tier B \.NET scripts, and native zero\-splice Live Data Viewers directly on Windows, macOS, Linux, and Docker/CI \(differential\-parity verified live against DTExec 15–17 on SQL Server 2022/2025\)\.
- **Opt\-In Remote Windows Execution Host \(VariaRemoteHostService\) and Two\-Tier Remote Extension Editing:** Pair an optional standalone Windows host \(the versioned varia\-remote\-host win\-x64 zip, User\-Session or non\-SYSTEM Windows Service\) over TLS 1\.3 \+ mandatory mTLS HTTP/2 or a hardened OS\-ssh loopback tunnel with single\-use 192\-bit varia\-pair:// URIs, SHA\-256 host pinning, TOCTOU\-free DNS\-SSRF and allowedRoots containment, and audit logging—unlocking 100% native Windows execution, Live Data Viewers, Validate, Metadata Refresh, Extension/Icon discovery, Tier 1 Reflected Extension Editing \(Session 0 safe \+ Monaco\), and opt\-in Tier 2 Remote WinForms \(2A PNG\-tile streaming or 2B verified Windows Server RDS RemoteApp user\-SID handoff\)\.
- **Clean\-Room ManagedDTS Facade and SHA\-256\-Pinned \.varia\-ssis\-pkg\.zip Plugins:** Run pure\-IL net472 custom tasks and Tier A scripts cross\-platform via 6 isolated TypeForwardedTo shims in dts\-facade/ and a collectible AssemblyLoadContext, backed by a Workspace\-Trust\-gated plugin store with zip\-slip/bomb hardening, \.varia/plugins\.lock\.json SHA\-256 pinning, optional Ed25519 signature verification, and externalTools probes\.
- **Task\-Level Hybrid Split Execution:** Execute predominantly cross\-platform packages locally in \.NET while transparently proxying individual Windows\-only leaf tasks to a paired VariaRemoteHostService host with non\-sensitive ReadWrite variable sync, unified Stop/Data Viewer routing, \[Remote: host\] telemetry badges in Grouped Output and Gantt, and Portability Analyzer guardrails \(PORT002, PORT012, PORT015–PORT017\)\.
- **SSIS Studio Getting Started guide:** Added the offline Build and deploy with SSIS Studio guide and interactive workflow illustration under Help › Getting Started covering Workspace Trust, lossless cross\-platform open, unified 4\-mode execution \(Local Windows, Local \.NET, Remote Windows Host, Hybrid Split\), Tier 1/2 remote custom extension editing, Clean\-Room ManagedDTS plugins, visual designers, Linked Scripts & Blueprints, Schema Propagation, Live Data Viewers, Solution Search, Environment Matrix, Semantic Git/PR Diff, Heat Map & Gantt Timeline, and Linter/Validate\.

#### Workbench

- **Choose how Varia reaches the internet:** Tools › Options › Environment › Network sets the proxy for BigQuery, BigQuery Storage Read, Microsoft Entra sign\-in and update checks: Automatic \(the system's settings, PAC scripts included, now also on Linux desktops\), None, or a proxy server of your own \(http, https, socks4 or socks5\) with a bypass list, for all of them or each on its own\. A proxy that asks who you are gets your Windows or Kerberos sign\-in, or a user name and password you save under Proxy sign\-in, kept protected by the operating system\.
- **Application icons and \.sql / \.sqlplan file associations:** Packaged builds now ship Varia's operating\-system application icon on Windows, macOS, and Linux \(including Linux main and popout windows\) and register \.sql and \.sqlplan file associations\.
- **Linux \.deb package with AppArmor sandbox profile:** Linux releases now include a Debian/Ubuntu \.deb package alongside the AppImage, installing Varia's desktop entry, icon, \.sql/\.sqlplan MIME associations, and /etc/apparmor\.d/varia\-sql\-manager \(userns\) so Chromium's sandbox works out of the box on stock Ubuntu 23\.10\+/24\.04\+ without a setuid\-root helper\.
- **Single\-crash Copy details and Help › Copy Diagnostics:** The unexpected backend restart banner now offers Copy details after a single backend crash \(not only after a crash loop\), and Help › Copy Diagnostics copies a bounded in\-memory report of backend diagnostics, main\-process events, and sanitized renderer error stacks without writing to disk or capturing SQL text, object names, values, credentials, or connection strings\.

#### Queries

- **Virtualized Monaco Messages pane with lifted output limits:** The Messages tab and Messages strip now render through a read\-only Monaco editor with Ctrl\+F find, red error accents and scrollbar markers, virtualized Go to line navigation, and a docked BigQuery Job Summary Card area, while raising the message cap to 20,000 entries / 4,000,000 characters \(bounded to 4 MiB on the wire with late error retention\)\.
- **Parse T\-SQL syntax without executing \(Ctrl\+F5 / ⌥⌘F5\):** Added Query › Parse \(also in the query toolbar and editor context menu\) for SQL Server tabs, validating the selection or full script through SQL Server under SET PARSEONLY ON on an isolated non\-pooled connection without mutating data or touching the tab's session or open transactions, with mapped line numbers and Go to line links in Messages\.

#### Query editor

- **Query size warnings:** Query tabs and the editor status bar now display a non\-intrusive warning when a script or current selection exceeds the 1,000,000\-character execute limit \(suggesting selecting a smaller range\) or approaches/exceeds the 5,000,000\-character \(5 MB\) save limit\.

#### Connections

- **Change expired SQL Server passwords in Connect:** When SQL Server requires a password change at login \(errors 18487 and 18488\), Connect now opens an inline Change Password panel to enter and confirm a new password, updates any remembered password automatically, and signs in right away\.
- **Manual Reconnect All:** Added an explicit Reconnect All command \(available in the command palette, File menu, Object Explorer toolbar and context menu, and the post\-restart banner when eligible servers exist\) that reconnects lost or disconnected Explorer servers with resume intent two at a time noninteractively without auto\-rerunning after unexpected backend restarts\.

#### Integration Services

- **Stop blocked SSIS Execute Package and Stop Operation requests:** Execute Package now offers a Stop button while starting, and Operations shows an inline Cancel button while a Stop Operation request is waiting on SSISDB locks\.

#### Results grids

- **Configurable per\-cell character and binary retrieval limits:** Tools › Options › Query Results › SQL Server › Results to Grid now exposes bounded limits for non\-XML text characters \(default 65,535, up to 2,097,152\), XML/JSON characters \(default 2,097,152, up to 4,194,304\), and binary bytes \(default 32,766, up to 4,194,304\), charged to the result memory budget and strictly bounded below the 8 MiB per\-row limit\.

#### Execution plans

- **Operator estimated cost percentages and ranking:** Execution plan operator cards now show compact optimizer\-estimated cost shares \(Est\. cost: n%\) with a subtle proportional accent bar, statement headings and the statement selector show each statement's share of the batch's estimated cost \(Est\. n% of batch\), and the outline's ranking selector adds Estimated cost · optimizer alongside Hover and Properties cost share details \(all explicitly labelled as optimizer estimates\)\.
- **Retained canvas geometry and low\-zoom LOD:** Panning, zooming, hovering, and selecting in execution plans now reuse retained static card and edge geometry with a lightweight highlight overlay and switch to a simplified batched LOD layer below 15% zoom for smoother interaction on large plans\.

#### Table Designer

- **Hot exit and AutoRecover for unsaved Table Designer drafts:** Closing or reloading Varia \(or recovering after a crash via AutoRecover\) now keeps unsaved Table Designer drafts alongside their server target, reopens them disconnected and editable locally, and refreshes database metadata in place when their server reconnects\.

### Changes to everyday use

#### Workbench

- **Linux keyring and AppArmor guidance:** Keyring notices and docs now explain starting Varia with \-\-password\-store=gnome\-libsecret or \-\-password\-store=kwallet6 on Linux window managers that Chromium does not auto\-detect, and the Linux sandbox refusal now points to AppArmor user\-namespace install notes instead of a nonexistent setuid package\.
- **In\-place Linux AppImage self\-updates:** Updating a Linux AppImage now replaces the running AppImage file in place at $APPIMAGE \(matching Windows Portable\) instead of renaming it to the new version, keeping \.desktop entries, dock favorites, symlinks, and AppImage launchers working across updates\.
- **Stricter drag\-and\-drop file guard:** Dragging files onto the window now allows only \.sql, \.sqlplan, \.xml, \.txt, \.ddl, and \.tsql files outside Varia's user\-data folder, standard credential directories \(\.ssh, \.aws, \.azure, \.config/gcloud, \.gnupg\), and dotfiles, resolving symlinks before opening \(File › Open and command\-line launch remain unrestricted\)\.
- **Removed the classic toolbar option:** Removed the deprecated Show the classic toolbar setting \(environment\.layout\.classicToolbar\) in favor of the header toolbar and per\-tab query bar; existing settings\.json files that still contain the old key continue to load cleanly without warning or quarantine\.

#### Connections

- **Paste Connection String resets stale settings and lists ignored keys:** Parse & Fill Form now resets SQL Server connection settings to defaults when pasting a connection string with a server so stale settings from a selected History entry do not carry over, and reports any ignored or unsupported connection string keywords \(never values\)\.

#### Queries

- **Coordinated Transaction default timeout and BigQuery rollback notices:** When Execution time\-out is 0, the Run Mode dialog and timeout messages now explain the default 5\-minute \(300 s\) Coordinated Transaction safety timeout, and BigQuery rollbacks log a Messages notice when ephemeral session cleanup is not confirmed immediately\.
- **Per\-target multi\-server timeouts and parallel Coordinated Transaction fan\-out:** Multi\-server queries now run pre\-flight under its own bounded 30\-second timeout and start each target's Execution time\-out when that target begins executing instead of sharing one run\-wide timer across queued waves or sequential steps\. Coordinated Transaction now runs all targets in parallel \(up to 32, bounded by the global 64\-connection cap\) without the 8\-way wave throttle so wave\-1 locks are not held waiting on queued waves\.
- **Honest best\-effort commit barrier wording for Coordinated Transaction:** The Run Mode dialog, help guide, and documentation now describe Coordinated Transaction as a best\-effort commit barrier \(not atomic two\-phase commit\), noting that a commit\-time conflict or refusal on one target cannot undo peers that already committed and is reported as Partial failure\.
- **Disconnected multi\-server targets block execution:** Multi\-server and Cross\-Engine tabs now refuse to execute with a warning naming disconnected enabled targets \(rather than silently dropping them or falling through to the single\-target shortcut\), and the target trigger clearly displays disconnected counts \(such as 1/3 SQL Servers · 2 disconnected\)\.
- **Actual execution plan fallback guidance:** Messages shown when lightweight Extended Events actual plan capture is unavailable \(unsupported SQL Server 2016, missing Extended Events permissions, or startup failure\) now point to the manual SET STATISTICS XML ON workaround\.

#### Results grids

- **Refuse Copy on overlapping non\-aligned multi\-selections:** Copying Ctrl\-selected blocks that overlap without sharing exact rows or exact columns now refuses Copy with a clear notice \(matching Excel\) instead of duplicating overlapping cells, while aligned overlapping blocks continue to merge cleanly\.

#### Google BigQuery

- **Windowed Maximum rows Storage Read note:** Load into memory now logs a concise Messages note \(and BigQuery docs note for both Load into memory and Save Results As\) when Storage Read loads or exports a capped unordered windowed query whose N\-row subset may differ from the windowed grid's block cache\.

#### Integration Services

- **Unquoted sensitive placeholders in Execute Package scripts:** Execute Package scripts now emit an unquoted sensitive\-value placeholder in angle brackets with a header comment when sensitive values are present, so an unedited script fails to parse instead of passing placeholder text as a secret\.

#### SQL Server Agent

- **Cross\-platform guidance in SQL Server Agent:** Replaced Windows\-only SSMS instructions across SQL Server Agent job steps, mail checks, schedules, and Agent Properties with cross\-platform T\-SQL and query window guidance\.

#### Search Objects

- **Saved search index moved to OS cache and safer multi\-database indexing:** Production Search Objects disk caches now live in the per\-machine OS cache folder \(%LOCALAPPDATA%\\Varia\\SearchIndex, \~/Library/Caches/Varia/SearchIndex, or $XDG\_CACHE\_HOME/varia/SearchIndex / \~/\.cache/varia/SearchIndex\) rather than roaming profile directories \(keeping search\-index\-key\.json in userData, preserving custom \-\-user\-data\-dir isolation, and safely cleaning up any unlocked legacy folder\)\. Bulk SQL Server indexing now skips AUTO\_CLOSE and SINGLE\_USER databases cleanly \(keeping RESTRICTED\_USER accessible to DBAs, with manual per\-database Refresh still indexing skipped databases\), and whole\-server freshness checks prioritize hit and active\-tab databases and cap due\-by\-age checks at 20 databases per cycle while advancing fairly across passes\. Literal definition searches also scan compressed UTF\-8 definitions directly without UTF\-16 transcoding\.

### Fixes

#### Workbench

- **Shell fault close and recovery resilience:** A renderer UI error no longer tears down the window\-close, hot\-exit, or AutoRecover handlers; AutoRecover flushes immediately on a fault, the failure screen accurately states when Reload keeps open queries, and pending prompts are cancelled so closing cannot hang\.
- **Toolbar, tab, popout window, and dialog polish:** Eliminated redundant header toolbar, query bar, and document tab redraws during editor cursor movement and unrelated connection updates; fixed View as table in popped\-out live charts and resize/focus handling in popout windows; extended modal focus and inert guards to popped\-out dialog windows and the Workspace Layouts dialog; prevented initial\-frame layout flashes in split inspectors and the Connect dialog; stabilized Cross\-Engine query editor mounting across tab switches and Split/File view toggles; fixed SQL Server Agent success and warning theme highlights; kept the tab overflow popover open across background refreshes; prevented dismissing the AutoRecover dialog while discarding; cleaned up time picker listeners on unmount; and synced window maximize/restore controls when dialog windows are resized by the OS\.
- **Options window unsaved\-changes guard:** Closing the Tools › Options OS window via Alt\+F4 or the macOS close button now prompts to confirm discarding unsaved settings, theme, or shortcut edits \(moving over the main window with focus on the confirmation bar\) instead of discarding them silently\.
- **Options dialog keyboard, layout, and Apply fixes:** Pressing Enter inside a PropertyGrid field \(Commands, Scripting, Editor Tab and Status Bar\) now confirms the field instead of closing Options, Apply preserves concurrent shortcut edits made while saving, per\-row Reset and Revert buttons are keyboard\-focusable without shifting text\-input widths, and typing in settings avoids unnecessary page\-wide re\-renders\.
- **Restore Database and Server File Picker fixes:** Output file pickers \(Standby, Tail\-Log, Rollback undo, and Log backup files\) now accept new filenames while source backup device pickers continue requiring existing files, typing in Restore drafts no longer cancels or re\-fires RESTORE FILELISTONLY, Device Refresh refreshes server facts, switching Files of type shows non\-destructive busy/refreshing feedback on slow folders, and large server folders virtualize rows smoothly while typing in File name\.
- **In\-window modal focus trapping:** In\-window modal dialogs now mark the background workbench inert while open, keep backdrop clicks from dropping focus to the page body, and retain Escape and Shift\+Tab handling across all modal dialogs\.
- **Number\-input scroll wheel guard:** Scrolling the mouse wheel over a focused numeric input no longer silently steps its value in the main window or dialog windows, while keeping modal keyboard handling intact\.
- **Native dialogs in popouts and cleaner file\-save errors:** Native prompts and file choosers now attach to the active query or panel popout window \(restoring a minimized parent instead of hiding behind it\), and file\-save permission, lock, read\-only, or disk\-full failures show plain sentences instead of raw system errors naming temporary files\.
- **Hot exit for oversized unsaved tabs:** Oversized unsaved tabs past the per\-document character limit now fall back to the close prompt instead of failing to save the session and blocking window close, and close\-time session capture avoids duplicate reads and large temporary memory allocations\.
- **In\-place save fallback for hard\-linked files and restricted folders:** Saving continues to use atomic temp\-file replacement for normal files, and now falls back to a targeted in\-place write when saving an existing writable hard\-linked file \(nlink \> 1\) or when temp\-file creation is denied \(EACCES/EPERM\) on an existing writable file\.
- **Hardened Windows staged updates, safer window close and popout lifecycle, and faster main\-process file I/O:** Staged update cleanup and swap launching now run exclusively through Varia\.Updater\.exe's user\-ownership checks, update fetches validate every HTTPS redirect hop manually, Restart to Update no longer hangs when superseded by a newer release, window close preserves AutoRecover copies until session verification completes, non\-expired AutoRecover entries stay recoverable across retention purges, popout crash/reload teardown closes native context menus first and defers destroying dialog\-parenting popouts so native dialogs cannot deadlock, and repeated saved\-password lookups, multi\-tab Ctrl\+S saves, and startup session restores avoid redundant disk I/O\.
- **Shortcuts All\-view gesture filtering and Getting Started section search:** Filtering in Tools › Options › Environment › Shortcuts \(All view\) now applies @modified, @conflicts, @unbound, @source:, @scope:, and @command: tokens to mouse gestures and includes gesture changes in the Modified, Conflicts, and Unbound chip counts; Help › Getting Started search now also matches guide section titles\.

#### Table Designer

- **Table Designer editing, header alignment, and Properties \(F4\) fixes:** Column commands \(Insert/Delete Column, Set/Remove Primary Key\) now commit active cell edits keyed by stable row identity so blur cannot overwrite adjacent columns, clicking another cell while editing the bottom placeholder row keeps the clicked selection, column headers stick inside the scroller to stay aligned on scroll, Properties \(F4\) displays property descriptions, the Identity Specification parent row stays visually interactive, and arrow\-key navigation avoids full validation and global context updates\.

#### Connections

- **Rejected saved SQL passwords stay suppressed across restarts:** When a saved SQL Server password is rejected on sign\-in, Varia now persists a nonsecret rejected flag on that revision \(keeping its encrypted ciphertext intact\) so startup auto\-reconnect does not replay it after a restart and Connect replaces the saved\-password indicator with a clear notice until fresh sign\-in proof or a password update clears it\.
- **Contained databases and Failover Partner in Connect:** Load databases, Test Connection, and Save with Remember password now clear Failover Partner during blank\-database discovery \(avoiding an Initial Catalog validation error\) and fall back to Database Name when the default\-database sign\-in fails for a contained database user or an unavailable default database \(keeping Failover Partner on the retry\), while passive database discovery no longer quarantines a valid remembered password on a redacted login failure\.
- **Unpooled SQL Server connection opens:** Opening unpooled SQL Server connections \(query sessions, Connect, object and SSIS actions, and multi\-server targets\) now avoids throttling behind slow or unreachable servers while preserving immediate Stop and deadline cancellation\.
- **Request timeout reporting:** Requests whose deadline expires while cancelling now reliably report a timeout error instead of a cancellation\.
- **Locked and expired SQL login errors:** Locked or expired SQL Server login errors now prompt for credentials instead of reporting a network failure\.
- **Interactive Connect waits for active document tasks:** Interactive Connect now waits for an active main\-window document task before adopting a newly opened connection and shows connection errors inside the dialog\.
- **Non\-blocking database actions, BigQuery isolation, and startup readiness:** Long\-running SQL Server database actions \(such as Restore Database\) and database\-list discovery no longer block unrelated connects, disconnects, or window close, BigQuery connections are exempt from SQL Server password\-change fencing, and connecting while the backend is still starting reports BACKEND\_UNAVAILABLE consistently instead of RESULT\_UNAVAILABLE\.
- **Connect filter matches environment tags and clarifies empty filter states:** Filtering saved SQL Server and BigQuery connections in Connect now matches environment labels and badge tags \(PROD, DEV, STAGING, TEST, and custom labels\) as well as SQL Server, and empty filtered Favorites, Recent Connections, and Registered Servers lists now say "No matching \.\.\." instead of "No favorite/recent connections" or "No registered servers\.\.\."\.

#### Queries

- **Cancellable SQL Server database switches:** Switching databases before query execution, during estimated plan capture/cleanup, in SSIS Create Catalog, and when restoring pooled scripting connections now uses a single cancellable USE \[escaped\]; helper with TDS Attention and a bounded 30\-second fallback timeout when Connect Timeout is 0, instead of SqlClient's blocking non\-cancellable ChangeDatabaseAsync\.
- **Safer Coordinated Transaction commit barrier:** Coordinated Transaction now verifies every parked SQL Server session \(confirming statistics output is off and an active, committable transaction is open\) in a cancellable preparation step before issuing commits, and decouples the final commit step from Stop so a late cancel cannot split commits across servers\.
- **Accurate multi\-server result alignment and target labels:** Multi\-server Combined and Compare views now align result sets by statement order within each batch and iteration instead of arrival order, skipping auto\-combine with an explicit warning when a batch errors or returns differing result\-set counts across servers\. Connections that share a display label are automatically disambiguated in Combined and Messages pills\.
- **Smoother execution plans and query toolbar:** Live and streaming execution plans now update their layout in place without flashing or recreating the canvas, linked plan comparisons pan and zoom smoothly together, and the query bar's elapsed timer updates in isolation \(every 100 ms under a minute, every 1 s thereafter\)\.
- **Instant cached Change Database \(Ctrl\+U\) with cancellation:** Change Database now reuses the connection's cached database list immediately instead of triggering an uncancellable round\-trip on every open, and coalesces and cancels in\-flight loads when dismissed\.
- **Oversized live execution plans and actual plan startup cleanup:** Sampling an oversized live execution plan now cancels the SQL Server command immediately instead of draining the remaining XML payload, and failed actual execution plan startup closes and releases its observer connection right away\.

#### Results grids

- **Open Value and row highlighting follow the drawn sort order:** Open Value and row highlighting now follow the grid's currently drawn sort order while a new sort or filter view is being swapped in\.
- **Results grid streaming and Copy:** Slow SQL Server queries now surface rows on the 20 ms first\-page and 200 ms idle intervals even when rows span network packets mid\-row\. Copying from a sorted or filtered view now rejects selections past the copy size floor immediately, builds view pages once instead of twice, stops at the 64 MiB limit, and honours cancellation\.
- **Faster Copy and Save through scattered sorted views of packed results:** Large scattered sorted\-view Copy and Save Results As over packed results now unpack once in parallel when budget allows and otherwise fall back to a bounded\-memory block\-reordered base\-page gather instead of unpacking roughly one page per row\.
- **Smoother Results Grids, Messages, and Execution Plans:** BigQuery remote views, samples, and re\-runs now settle immediately from their completed summary without flashing blank or reporting still\-loading; multi\-block Copy on comparisons and live grids merges aligned whole\-row and visible\-cell blocks cleanly across hidden suffix columns; clearing a grid selection on swap now notifies Cell Preview and selection subscribers; GridView drag scrolling, ResultsToolbar search\-count updates, ResultsTabs \+1 overflow dismissal, ResultsStack scrolling, streaming MessagesView appends and scroll widgets, and PlanCanvas/PlanViewer operator filtering and outline scrolling eliminate redundant reflows and re\-renders; and initial rowBytes requests no longer stall on a generation\-0 retry penalty\.
- **Faster result loading, packing, and filtering with safer memory accounting:** Wide result ingestion, page sealing, typed column compression, and text filtering now run with less lock contention and fewer allocations, and concurrent result\-set unpacking and demotion keep result memory budgets accurate\.

#### Query editor

- **Faster, more accurate T\-SQL IntelliSense:** Completion and hover now resolve CTEs, derived tables, and subquery aliases on the last statement before END, ELSE, END TRY, and END CATCH without splitting CASE \.\.\. ELSE \.\.\. END expressions; superseded completion requests cancel immediately instead of blocking later keystrokes; keyword, date\-part, @@ global, and local\-variable completions no longer wait while the search index finishes its initial build; large databases rank the top 500 objects without scanning the full catalog into memory; and cross\-database suggestions re\-query as you type more characters when capped at 50 matches\.
- **Responsive T\-SQL completions during background diagnostics:** Background diagnostics now parse on a separate reserved\-stack worker thread so diagnostics on other tabs never block foreground completions, hovers, or Go To Definition, and T\-SQL language requests reuse the broker's document fingerprint instead of re\-hashing the script multiple times\.
- **Hover on three\-part schema\.table\.column expressions:** Hovering over the table segment of a three\-part schema\.table\.column reference in T\-SQL now resolves the table tooltip accurately\.

#### Google BigQuery

- **Stop during BigQuery job submission cancels the job once it appears:** Pressing Stop while a BigQuery query is still being submitted now waits for submission to finish and retries cancelling the job until BigQuery reports it, instead of sending a single cancel before the job exists\.
- **Re\-attached BigQuery ORDER BY queries keep their row order:** Re\-attaching to a BigQuery query with a top\-level ORDER BY \(or unknown SQL text\) now reads through a single Storage Read stream during initial load, Load into memory, and Save Results As instead of interleaving up to four streams\.
- **More resilient multi\-project BigQuery Coordinated Transaction commits:** Ephemeral BigQuery Coordinated Transaction commits now retry retryable unsent refusals \(HTTP 429, rateLimitExceeded, and transient pre\-send transport errors\) across the full commit budget instead of aborting after 3 attempts while peers are committing\.
- **BigQuery properties cancellation and routine parameter filtering:** Superseded or closed BigQuery metadata reads in Search Objects, Peek, and Properties now cancel in\-flight requests cleanly, and filtering routine parameters matches implicit IN modes and unnamed parameters\.
- **BigQuery derived\-view cell limits, first\-rows rate\-limit retries, and Storage Read retries:** Derived views over windowed BigQuery results now honour configured per\-cell character and binary limits, first\-rows sampling retries transient HTTP 429 and rateLimitExceeded responses with backoff, and BigQuery Storage Read stream recovery honours its configured retry count\.
- **Instant BigQuery Job History filtering and Clear filters:** Filtering loaded BigQuery Job History rows by state, type, statement, Started from Varia, search text, or cost display now recomputes immediately in memory \(including while paused\) without firing redundant REST refreshes, and Clear filters now clears active or drafted Search text without blur\-committing drafts on chip or Clear clicks\.

#### Search Objects

- **More responsive editor lookups and Search Objects with large indexes:** Saved Search Objects index parts now load in the background so IntelliSense completion and lookups honour their wait limits instead of blocking while reading from disk\. Search Objects also skips redundant memory checks while searching large or partially cached indexes, and BigQuery indexing avoids unnecessary memory scans while loading dataset details\.
- **Skip redundant hit row redraws:** Search Objects now skips re\-rendering unchanged hit rows while typing or indexing\.
- **Accurate Search Objects matching and recovery:** Fuzzy Match now honours Match Case, defers to \*/? wildcards, and matches 3\-part database\.schema\.object and project\.dataset\.object names; Regular Expression searches without a literal \. now match qualified schema\.object labels; Whole Word handles leading and trailing dots \(such as \.Sales and dbo\.\); and pending typing timers or failed search requests clear cleanly without leaving the search pane stuck on "Searching…" or stalling All Servers fanout\.
- **Complete on\-disk Search Objects results and case\-sensitive schema lookups:** On\-disk searches now populate SSIS Catalog folder/project metadata and preserve full Folder\.Project\.Package\.Param and Job\.Step labels, keep same\-named SSIS objects from different folders or projects distinct, stream oversized saved name tables \(\> 7\.5 MiB\) directly instead of skipping them, avoid per\-block large\-object allocations while reading saved index blocks, and preserve case\-variant schema names in autocomplete on case\-sensitive databases\.
- **Steady Search Objects upward scrolling, inline tab Clear button, and faster multi\-server/cold batches:** Scrolling up through variable\-height virtualized Search Objects results now preserves the viewport anchor as unmeasured rows above the viewport settle, the Search Objects tab now includes an inline Clear \(×\) button matching Object Explorer's search bar, and cold\-search patch application and All Servers hit lookup run in linear time without per\-hit group reallocations\.

#### Object Explorer

- **Object Explorer refresh and dialog focus:** Table Designer, New Database, Restore Database, and Database Properties now refresh the live Object Explorer folder after a server reconnect; closing an object dialog opened from outside the tree restores focus to its opener without clearing multi\-server selection; and disconnecting while delivering an object dialog's script keeps the dialog disconnected\.
- **Database and schema name quoting in permission checks:** Permission checks for databases and schemas now quote names containing dots or brackets properly so those databases are no longer skipped when scanning a login's mapped users or checking database actions\.
- **Safer Database Rename and object action error handling:** Database Rename now verifies the database's identity before closing connections or renaming, and if stopped right as SQL Server finishes the rename, restores multi\-user or restricted access under the new name instead of leaving it in single\-user mode\. Unexpected failures during object action steps now report a clean error without exposing internal details while still recording completed steps and running cleanup steps\.
- **Credential scripting warning:** Scripting a credential with CREATE or DROP and CREATE now shows a warning that SQL Server does not store the secret in catalog views and that SECRET must be supplied before running\.
- **Unreachable servers no longer stall Object Explorer for healthy servers:** Object Explorer now opens backend connections outside the global execution gate with a 15\-second connect timeout and guarantees every idle server at least one concurrent slot \(up to 16 total\) in both the renderer and backend so stalled servers cannot starve healthy ones\.
- **Explorer filters, empty first pages, and Table Properties scripting:** Object Explorer's Does not contain Owner filter now preserves objects with a NULL owner, folders whose first page is empty with more pages available stay expanded to load page 2, and Table Properties Script delivery no longer fails when an edit supersedes an in\-flight preview\.
- **Reliable Object Explorer paging, Restore collision checks, and faster Login Delete scans:** Tables folders now skip past Microsoft\-shipped and unlisted internal tables \(such as temporal history, graph, filetable, external, and ledger tables\) without returning empty pages or phantom cursors, SQL Server Agent Jobs pagination breaks ties on job\_id so duplicate job names never skip across page boundaries, normal page reads no longer send unnecessary SQL cancel packets, Restore Database checks existing database file ownership by resolved database identity on case\-sensitive servers, and Delete Login batches mapped\-user scans across databases \(up to 16 per round\-trip\) with per\-database fallback\.
- **No\-op unchanged Explorer filters and smoother tree scrolling:** Confirming Filter Settings with an unchanged filter no longer detaches children, collapses subtrees, or reloads from SQL Server, and Object Explorer coalesces rapid scroll bursts per animation frame instead of forcing synchronous layout flushes on every scroll event\.

#### Integration Services

- **Clearer SSIS Execute Package and catalog action errors:** If Execute Package fails or is stopped after creating an execution, the error now names the created execution ID, and unexpected errors during SSIS action steps record failed and skipped steps and run Create Catalog cleanup cleanly\.
- **Instant SSIS Operations and Execution filtering:** Narrowing untruncated SSIS Operations or live Execution message/task filters now recomputes immediately in memory without stalling while paused or load\-guarded \(and triggers an immediate SQL reread only when widening or truncated\); finished untruncated executions filter messages locally even while disconnected; and Clear filters / chip clicks no longer blur\-commit uncommitted text drafts\.

#### SQL Server Agent

- **Faster, more reliable Log File Viewer history loading:** Log File Viewer no longer sends extra requests when a history row's message already fits in the grid, and reading full truncated messages without sysadmin now narrows the query to that step and date so older rows load reliably\.
- **Lower idle msdb load and memory use for SQL Server Agent history:** Job history and Job Activity Monitor's Last Run drawer now reuse cached history rows across idle ticks when no job is running and last\-run metadata is unchanged \(forcing a full re\-read every 4th tick, on manual refresh, or on filter changes\), and Log File Viewer releases its cached history rows while paused or idle without shortening searchable messages while active\.
- **Immediate Activity Monitor and SQL Server Agent filtering:** Activity Monitor filters, Recent Expensive Queries ranking \(across all eligible queries before slicing to the top 200\), and Job Activity Monitor view/search filters now recompute immediately in memory without re\-querying SQL Server \(including while paused\); Job Activity Monitor's Between retries tile stays mutually exclusive with Running/Failed/Disabled tiles; Clear filters \(including empty\-state actions\) clears uncommitted filter drafts without blur\-committing them; and Log File Viewer disables Outcome and Step \# in error\-log\-only mode while debouncing and clamping Step \# inputs above 1,000\.
- **Faster Log File Viewer error\-log date filtering and reset safety:** Switching Log File Viewer's error\-log filter from All dates to a date window now recomputes in memory without re\-running xp\_readerrorlog across archives, and in\-flight error\-log reads no longer overwrite a cleared cache after reset\.
- **Smoother Activity Monitor, SQL Agent History, Log File Viewer, and Schedules filtering:** Switching Activity Monitor panes after opening no longer flashes a false Stale badge, refresh\-interval changes apply immediately, Resource Waits / Data File I/O pending filter notices correlate cleanly with backend updates, Is not blank live column filters are preserved when reopening a popover with zero blanks, clearing search boxes to empty applies immediately without a 300 ms delay, Agent Job History switches All/Failed in one round\-trip and skips wasted re\-renders and sparkline ring reallocations on routine live ticks, Log File Viewer counts checked jobs in O\(N\) time, Job Activity Monitor's status tile respects blank/non\-blank filters, and non\-sysadmin Schedules filtering matches loaded Used by job names\.

### Things to know

- **SSIS Studio Workspace Trust and platform runtimes:** Newly opened SSIS folders start in Restricted Mode until explicitly trusted; building scripts, testing connections, refreshing metadata, building \.ispac packages, deploying, and executing packages require Trusted Mode\. Native ManagedDTS execution, WinForms component editors, and local Installed Extensions discovery require Windows with SQL Server Integration Services 2019–2025 \(or a paired opt\-in Remote Windows Execution Host on macOS, Linux, or SSIS\-less Windows workstations\); the built\-in cross\-platform \.NET runtime runs supported packages directly on all platforms\.
- **Apple silicon only on macOS:** Varia for macOS ships for Apple silicon only\. A copy on an Intel Mac still says when a release is out but finds nothing to install for it\.
- **BigQuery bills its queries:** Metadata, previews, dry runs and reading results are free, but queries and scripts are billed by Google\. Varia estimates each one before it runs and asks above your cost threshold; an estimate can be low for scripts and external tables\.
- **Saved search indexes on older Linux:** Saving Search Objects indexes needs glibc 2\.34 or later; on older systems such as RHEL 8 indexes are not saved between sessions\.
- **Unsigned builds:** Builds remain unsigned, and macOS builds are not notarized\. Your operating system may ask you to confirm that you trust the application\.

## [0.10.1] - 2026-12-04

Run SSIS packages from Varia and watch them live, a Cell Preview panel and raw copy in results grids, BigQuery sessions you can see and reset, Agent and SSIS objects in Search Objects, saved search indexes that work as a disk cache, Monaco editing commands, and a round of Agent, BigQuery and workbench fixes\.

### New and improved

#### Integration Services

- **Execute packages and watch them run:** Execute… on an SSIS Catalog package in Object Explorer or its runs page, or Re\-run… on a past run, opens an Execute Package tab: pick an environment reference with a preview of its variables, set parameters and connection managers \(required values are checked\), the 32\-bit runtime, logging level \(customized levels included\), memory dumps, Scale Out and property overrides, with a Script drawer showing the T\-SQL and hiding sensitive values\. A started package is followed in the status bar with its progress, Stop and Dismiss, and its run page streams messages, task timeline bars with progress and Data Flow row counts, with Pause and Stop Operation\. Object Explorer shows live status chips on servers, SSISDB, folders, projects and packages, and a running package's menu offers its current execution\.
- **A bigger, richer run history:** A package's runs open on a Run history chart: each run's duration as a bar coloured by outcome, with the median and the middle half of succeeded runs marked, hover cards, and tiles for success rate, failures, median, P90, trend and streak\. Choose 20, 50, 100 or all runs, and click a bar \(or reach it with the arrow keys and press Enter\) to open that run\. A run's page compares it with the 29 runs before it, its chart sits over the task timeline at the document's full width, and the failure callout names the first tasks that did not run\.
- **SSIS Catalog Properties:** SSISDB › Properties shows the catalog's properties as SSMS does and changes the writable ones: Clean logs periodically, Retention period, the default logging level, Periodically remove old versions, Maximum number of versions per project and, on SQL Server 2017 and later, the default execution mode\. Out\-of\-range values are marked before Apply, the Script drawer shows the calls, and a change another session made first is never overwritten\.
- **Change a project's environment references:** Project Properties' References section now adds and removes environment references in place\. Add reference browses the catalog's environments and says which bound parameters the new one would supply; Remove asks first and names parameters nothing else would supply\. A summary flags bound parameters no reference supplies\. SQL Server logins on a box server see the section read\-only, since SSISDB refuses them\.

#### SQL Server Agent

- **See which jobs share a schedule:** Manage Schedules has a Used by column with the first job, a count of the rest and a Shared tag\. Editing a shared schedule warns which jobs the change moves, Save says how many jobs it changes, and Save as new schedule moves your edits to a new schedule and leaves the shared one as it was\. A job's Schedules section gives the same warning, with Copy for this job only\.
- **Job categories:** Change category… in Job Activity Monitor recategorizes any number of selected jobs at once, and Change Category… in Object Explorer one job, after a preview of each job's current and new category\. Job Activity Monitor has a Category filter, and Object Explorer's Jobs folder can filter by category\.
- **A searchable Package field for SSIS steps:** An SSIS package step's package is one field showing its \\SSISDB\\… path\. Type any words from the folder, project or package name to search the whole catalog, as a ranked list or a tree of matching branches; an empty field lists the packages you picked on that server this session, and a pasted full path works too\.

#### Google BigQuery

- **See and reset what a tab's session changed:** After SET @@dataset\_project\_id or SET @@dataset\_id, the Dataset box shows the session's default with a Reset button, and the status bar follows\. A Session chip beside the estimate counts what the session holds that a fresh run would not: another default project or dataset, temp tables \(billed as storage\) and an open transaction\. Its mode Fresh each run runs every Execute without a session, as the BigQuery console does; Options › BigQuery › Sessions sets it for new tabs, and BigQuery: Toggle Session Mode switches it from the palette\.
- **A Job Summary card in Messages:** A finished query or script shows a Job Summary card in Messages with its destination table \(a temporary one with its expiry\), Inspect Properties, Copy SQL Ref, Query in New Tab, Insert, Show in Job History and a console link, and a Job details grid with the same fields as BigQuery's Job information, all without extra API calls\. A script maps each SELECT's temporary table to its result set\.
- **Stop the cost prompt for one tab:** The cost prompt's Don't ask again can now apply in this tab, until the tab closes or changes connection, or for the connection as before\. A tab that does not ask shows a muted bell on its estimate chip, and Query › Ask Before Costly Queries in This Tab turns the prompt back on\.

#### Query editor

- **Monaco editing commands and Monaco Advanced options:** The palette and Edit › Advanced add VS Code's line and multi\-cursor commands: Move and Copy Line Up/Down, Delete Line, Insert Line Above/Below, Duplicate Selection, Join Lines, Sort Lines, Delete Duplicate Lines, Trim Trailing Whitespace, Add Selection To Next Find Match \(Ctrl\+D\), Change All Occurrences \(Ctrl\+F2\), Add Cursor Above/Below and Add Cursors to Line Ends, while SSMS's own chords keep their meaning\. Selecting text highlights its other occurrences regardless of case\. Tools › Options › Text Editor › Monaco Advanced has 48 more editor settings with a live preview\.

#### Results grids

- **Cell Preview:** Clicking a JSON, XML or BigQuery ARRAY/STRUCT cell, double\-clicking any cell, Preview Cell or the results toolbar's Cell Preview opens a resizable panel beside the grid, docked left or right, with the value in a read\-only editor\. It follows the active cell unless pinned, shows the type, line count, size and line endings, and offers Pretty or Raw, language, Word Wrap, Show White Space, Find and Copy Raw; Open Value in New Tab still opens JSON, XML and plans in a tab\.
- **Raw copy and Copy Special:** Copying a single cell without headers now copies its value exactly, line breaks and tabs included, while Copy with Headers stays flattened\. Line breaks and tabs when copying multiple cells chooses Replace with spaces, Quote for spreadsheets or Retain, and the grid's menu adds Copy Raw and Copy Special: quoted TSV for Excel, CSV and JSON\.
- **Search cells, columns or both:** The results search box switches between Cells, Columns and Both, dims columns with no match in Both, and has a clear button\.
- **Column profile on the left, at any width:** The column profile can dock on the left of the grids as well as the right, from its header, its menu, the results toolbar's ⋯ menu or the palette, and dragging its edge sets a width that is remembered\. Options › Grid display has both settings\.

#### Queries

- **Drop several servers on a query:** Dragging one of several servers selected in Object Explorer carries them all: onto a single\-server query it makes a multi\-server query on them \(hold Shift to keep the query's own server too\), onto a multi\-server query it adds the ones it lacks, and onto a tab strip's empty space it opens a new multi\-server query\. Shift is the remappable Add Servers to Query gesture\.

#### Search Objects

- **SQL Server Agent and SSIS Catalog in Search Objects:** Search Objects now finds Agent jobs, job steps \(by their command text\), schedules, alerts, operators, proxies and categories, and SSIS Catalog folders, projects, packages, environments, parameters and environment variables, with new filter chips and details panes\. Double\-click, Enter or Ctrl\+Q opens the job, step, schedule or package directly\. Sensitive SSIS parameter and variable values are never read, indexed or saved\.
- **Saved indexes work as a disk cache:** Search indexes now keep what you use in memory and the rest on disk\. Connecting loads only names and reads the rest when an editor lookup or search needs it, so a large BigQuery project no longer has to fit in memory at once\. When Saved index disk limit is reached, indexes unused for 30 days and then the least recently used ones make room, and the file shrinks afterwards; one too large for the limit is flagged as not verified\. Search Objects tabs also search what is on disk, showing those matches in an On disk group below the others without moving hits you have already looked at; a full 2 GiB store takes a few seconds\. Ctrl\+Q and Object Explorer's search stay instant and link to the full search when matches may be on disk\.

### Changes to everyday use

#### Search Objects

- **Clearer index and memory reporting:** The index line says what is searched on disk, what was left out and why \(disk space, the disk limit or damage\), and when the saved index is in use elsewhere, damaged or too big for its folder, with a link to Saved index disk limit\. The Memory panel shows a shrink at once, its Saved on disk section shows stored bytes and the file's size, and Nerd metrics add the on\-disk parts\.
- **Index memory limit applies at once:** Index memory limit now runs from 512 MiB to 16,384 MiB and takes effect without reconnecting\. Several indexes building at once share a bounded allowance instead of each assuming free memory, and Clear Saved Search Indexes asks before deleting\.
- **Editor help while indexes load:** Completion, hover, preview drawers and Go To Definition wait briefly for an index part still loading from disk and then say it is loading instead of answering wrongly, and hover can be cancelled\. Error checking loads only what the active tab needs and checks again once it arrives\.

### Fixes

#### Workbench

- **Live status no longer goes quiet with many views open:** A window now runs up to 64 live views and a server up to 32, a server's views take turns instead of refusing extras, and a hidden, paused view lends its slot to Object Explorer's chips\. When status slows or waits, Object Explorer's footer and the live pill say so\.
- **Varia stays in front when Connect closes:** A successful Connect no longer leaves the main window behind other apps on Windows\.
- **Connect opens on a new connection:** Connect from the toolbar, File menu or palette starts a new connection with default settings instead of the last one's; History reconnects to earlier ones, and Reconnect still fills in its server\.
- **No duplicate server when connecting again:** Connecting to a connection already open in Object Explorer selects its existing root instead of flashing a second one\.

#### Google BigQuery

- **Queries run after SET @@dataset\_project\_id:** Once a session set @@dataset\_project\_id to another project, BigQuery refused every later query from the tab, even SELECT 1\. Varia now reads the session's defaults back, sends the Dataset box only where BigQuery accepts it, and says in Messages what the session changed\.
- **Changing the default dataset updates the connection:** Connecting again to a project you are connected to, with another default dataset, changes that connection's dataset instead of adding a second root\. New tabs use it; open tabs keep theirs\.
- **Peek says why it cannot read a table:** Without permission to read a table's rows, Peek and Properties name the missing permission with Retry and Show Columns instead of an empty grid, and an object whose metadata cannot be read says so once\.
- **Job History shows the whole range:** A range is no longer cut to its newest 1,000 jobs: it loads day by day with progress, keeping the newest 35,000\. Ranges are Last hour, 24 hours, 7 days and 14 days, and Custom… picks up to 14 days in BigQuery's 180\-day history\. Filters apply at once without listing again, and refreshes read less\.

#### SQL Server Agent

- **Instant run selection in Log File Viewer and Job History:** Selecting a run or changing a filter in Log File Viewer, Job History or Job Activity Monitor updates at once instead of after several seconds, and Run steps clears and shows loading while the new run's steps arrive\.
- **Schedule times take typed digits, and have a time picker:** Schedule time fields build each part digit by digit again \(3 then 0 gives 30\)\. They are now Varia's own 12\-hour field on every platform, with Up/Down, A and P, paste, and a picker on the clock button or Alt\+Down\. Operator pager hours and Restore's Backup Timeline use it too, and typed dates no longer turn into 1902\.
- **Log File Viewer's text filter finds a job by name:** The filter, now Job, step or message, matches job names and step names as well as messages\.
- **Last runs whose history was deleted:** When Agent's history limits delete a job's latest run, Log File Viewer still lists it, tagged history deleted, explains why and offers Agent Properties… to raise the limits\.

### Things to know

- **Apple silicon only on macOS:** Varia for macOS ships for Apple silicon only\. A copy on an Intel Mac still says when a release is out but finds nothing to install for it\.
- **BigQuery bills its queries:** Metadata, previews, dry runs and reading results are free, but queries and scripts are billed by Google\. Varia estimates each one before it runs and asks above your cost threshold; an estimate can be low for scripts and external tables\.
- **Saved search indexes on older Linux:** Saving Search Objects indexes needs glibc 2\.34 or later; on older systems such as RHEL 8 indexes are not saved between sessions\.
- **Unsigned builds:** Builds remain unsigned, and macOS builds are not notarized\. Your operating system may ask you to confirm that you trust the application\.

## [0.10.0] - 2026-11-29

Google BigQuery beside SQL Server, SQL Server Agent in full, queries across several servers and engines, built\-in IntelliSense with Microsoft Entra ID, search indexes that survive a restart, queries in their own windows, and redesigned Peek, Properties and comparisons\.

### New and improved

#### Queries

- **Query several servers at once:** Select several SQL Server instances or BigQuery projects in Object Explorer with Ctrl\+click \(⌘\+click on macOS\) or Space to open one query on all of them, and set each one's database in Query Targets\. Run it as a Coordinated Transaction, which commits on every server or rolls back on all of them without MSDTC, or Fire and Forget, in parallel or one server after another\. A Summary and a Combined grid bring the results together, ready to sort, filter, pivot and compare\. Help › Getting Started has a new guide, "Run queries across multiple servers"\.
- **Cross\-engine SELECTs:** New Cross\-Engine SELECT… edits Transact\-SQL and GoogleSQL side by side and combines their results\. It only ever reads: Varia checks that every statement is a SELECT as you type, again before running, and on BigQuery with a free dry run\. Leading DECLARE variable statements are allowed before the query in either pane\.
- **Plan menu and an Execute button that becomes Cancel:** The query bar's Plan ▾ menu holds Include Actual Plan, Include Live Plan and Display Estimated Plan, and its label shows which are on\. Beside Execute, a pill shows what will run \(All, Line N or Lines N–M\), and while the query runs Execute becomes Cancel with the elapsed time\. The classic toolbar keeps its separate buttons\.
- **Drag a server onto a query:** Drag a server or database from Object Explorer onto a query's tab or editor to move the query there, as Change Connection does\. Hold Ctrl \(⌥ on macOS\) over the editor to insert its name instead, or drop it on a tab strip's empty space to open a new query on it\.

#### IntelliSense and Search Objects

- **SQL Server IntelliSense built in, now with Microsoft Entra ID:** Completion, hover and live error checking now run inside Varia from the Search Objects index, answer in about a millisecond, and work with SQL logins, Windows authentication and Microsoft Entra ID; syntax errors show even in disconnected tabs\. Completion knows a script's temp tables, table variables, CTEs and aliases, suggests JOIN … ON conditions from foreign keys, finds tables in other schemas and databases as you type after FROM, and completes data types, date parts and @@ globals\. Error checking flags unknown tables, columns and aliases, ambiguous columns and duplicate aliases, follows the database's collation, and stays quiet where the index cannot be sure\. Microsoft SQL Tools Service is no longer included, so the download is about 60–100 MB smaller\.
- **Schema previews and an IntelliSense status popover:** Moving through suggestions shows each object's columns, keys, indexes and foreign keys \(for BigQuery, its rows, size, partitioning and top columns\), read from the index without querying the server\. The status bar's IntelliSense item opens a popover with the index's coverage and memory, Refresh Cache \(Ctrl\+Shift\+R\) and Settings\.
- **Cleaner suggestion lists:** Suggestions no longer include words from the document and show each item's kind and type on the right\. Enter inserts a new line while Tab or a click accepts a suggestion, so a short alias such as t typed after a table name is no longer replaced by TABLE\.
- **Search Objects indexes survive a restart:** Each database's and BigQuery dataset's index is saved to your profile, compressed and encrypted with a key held by the operating system's key store\. When you connect, an unchanged database or dataset is searchable at once and only changed objects are read again\. The saved copy is reused only when it still matches what the server shows you, permissions included\. While you are connected, DDL you run \(in any database, or on the server\) and periodic checks keep the index current, Object Explorer's Refresh checks it, and the index line says how fresh it is \("saved 2 h ago · checked just now"\)\. Save index between sessions, Saved index disk limit \(2,048 MiB by default\) and the palette's Clear Saved Search Indexes control what is kept, and a save that would pass the limit keeps that index in memory only\. On Linux without a keyring nothing is saved unless you allow it unencrypted\.
- **An index memory limit you can set:** Index memory limit \(Options › SQL Server Object Explorer › Commands, 512 MiB by default\) sets the memory all Search Objects indexes share\. A large BigQuery index now always leaves room for SQL Server's definitions, and when definitions are left out, the index line says how many and what to do\.
- **Search Indexer in Nerd metrics:** The Memory panel's Nerd metrics show what the Search Objects index holds, where its memory goes, what was left out, and how long the last build and search took\.

#### Workbench

- **Queries in their own windows:** Move Editor into New Window, or dragging a tab past the window's edge, moves a query, a multi\-server or cross\-engine query, or an XML, JSON or plan value into an operating\-system window of its own \(up to 16\)\. Each window has its own editor groups, splits and tab shelves; tabs dock between windows with the docking compass or move back to the main window, and hot exit and Reload Window bring the windows back where they were, docking them into the main window when their display is gone\.
- **Polished Options:** Search finds settings across every page, with highlighted matches and a breadcrumb to each page, and Modified lists the edits not saved yet, each with Revert\. Environment › General picks Dark, Light or Follow System and a palette with a live preview\. Apply saves without closing, Reset Page restores the current page, and on/off settings are switches\.
- **Release results from the Memory popover:** The status bar's Memory item shows the total in MB\. In its popover, Biggest results has × to release one result set and Close all to release every result that is not running, without closing any tabs\.
- **Release notes grouped by area:** Help › Release Notes can group a release's changes under areas such as Google BigQuery or SQL Server Agent, and a release can list as many changes as it needs\. Earlier releases read as before\.

#### Connect

- **Connect in its own window:** Connect opens in its own resizable window that remembers its size and the width of its saved\-connections list\. Favorites no longer repeat under Recent, connected servers show a green dot, removing an entry offers Undo, Advanced has a search box and a count of changed properties, and the Connection String tab adds Copy and Parse & Fill Form \(which never imports a password\)\.
- **Test Connection:** Test Connection in Connect's footer signs in with the form as it is and reports the result, with the databases the login can see, without saving anything or opening a connection\.
- **Save says what it does with a password:** With Remember password checked, Save checks a newly typed password with the server before remembering it, and a wrong one saves nothing\. Unchecking Remember password and saving forgets the saved password\.

#### Object inspectors and Peek

- **Redesigned Peek and Properties:** Peek cards and tabs, Table Properties and Database Properties share one layout: key figures across the top, tabs you can pick with Ctrl\+1 to Ctrl\+9 \(⌘1 to ⌘9 on macOS\), a resizable Vitals panel, and facts you click to copy\. Table Properties reads each tab only when you open it, and opening a table from Peek as a tab goes to Table Properties instead of a second Peek tab\.
- **Peek for keys and constraints:** Peek now describes primary keys, unique constraints and foreign keys, drawing a foreign key as a diagram of both tables with links to each and its ON DELETE and ON UPDATE actions\. Check, default and edge constraints show their column, expression, and whether they are enabled and trusted\. A table's Peek adds an Indexes & keys list, without needing VIEW SERVER STATE\.
- **Peek's lists are grids:** Peek's Columns, Parameters, Index columns, Events, Files, Server roles and User mapping lists are now grids you can select, sort, filter and copy from\. Columns and Parameters give each entry's type, nullability, key, identity and default, with a Definition ready to paste into a CREATE statement\.

#### Results grids

- **The column profile follows your selection:** The selected columns' cards are highlighted and scroll into view, and clicking a card selects its column\. Selected Columns Only lists just the selected columns, and holding Ctrl \(Cmd on macOS\) over the panel shows them until you let go\.
- **Better column filters:** A funnel's list now opens beside its column instead of over its values, and remembers the size you drag it to\. Its actions \(Tick the matches, Untick the matches and so on\) say how many values they touch; Ctrl\+click, Shift and Ctrl\+A select values and Space ticks them, so the filter works from the keyboard alone\. Ctrl\+Shift\+L \(⇧⌘L on macOS\) clears every filter on the grid\.
- **More lists copy like results:** Search Objects' columns, Activity Monitor's Session Details, Client Statistics, a plan comparison's differences, a live chart's View as table, Table and Database Properties' lists and SSIS property lists are now results grids: select, sort, copy with headers and Save Results As\. Long values in them no longer wrap, and numbers show without thousands separators, as in query results\. Ctrl\+C also copies rows as tab\-separated text from an execution plan's outline and Properties, Table Designer, Restore, Attach Databases, login pages and the Shortcuts table\.

#### Comparisons

- **One row per entry, with a toolbar:** A comparison now shows each row once, a changed value as its old value struck through, an arrow and the new value\. Its toolbar swaps the two results and switches Layout \(One row, or Two rows as before\), Exact text, and All rows or Changes only, in place\. Options › Query Results › SQL Server › Results to Grid › Comparisons sets the defaults\.
- **Choose how rows match:** Match pairs rows by position, by whole rows or by key columns you tick \(up to 16\), and a pair of results remembers its choice\. Chips show only added, removed or changed rows, and notices say what matching found\. Rows paired by a repeated key show ≈, and an added and a removed row that look alike show ? and name each other\.
- **Move between differences:** Go to Next Difference \(Alt\+F5\) and Go to Previous Difference \(Alt\+Shift\+F5\) step through a comparison's changes \("Change 2 of 31"\), and a strip beside the scroll bar marks where they are\.

#### SQL Server Agent

- **SQL Server Agent:** Servers that run Agent \(not Express or Azure SQL Database\) now show SQL Server Agent in Object Explorer: Jobs, Job Activity Monitor, Alerts, Operators, Proxies and Error Logs as SSMS shows them for your Agent role, updating live as jobs run and change\. Start, stop, enable, disable, rename and delete jobs, and start, stop or restart the Agent service, from the tree\. Help › Getting Started has a new guide, "Schedule work with SQL Server Agent"\.
- **Agent Overview:** Agent Overview shows a server's Agent at a glance, with health checks for failed jobs, owners that cannot log in, jobs that notify no one, short history retention, missing recommended alerts, Agent mail and unused schedules\. Each check names what it found and opens the editor that fixes it\.
- **Job Activity Monitor:** Job Activity Monitor lists a server's jobs live with their status, last outcome and next run; its tiles filter the list, and selected jobs can be started, stopped, enabled, disabled or given a new owner or schedule together\. A job you start is followed in the status bar to its outcome\. Activity Monitor names the job and step a session is running, with a link to the job\.
- **Job documents:** Each job opens in its own tab with its live state, Start, Start at step and Stop\. Edit its general settings, steps, schedules, notifications and alerts, and Save sends every change in one transaction; if someone changed the job meanwhile, nothing is saved and a field\-by\-field comparison helps you reload\. Steps are edited beside the list: T\-SQL with IntelliSense, PowerShell and CmdExec with proxies and Load from file…, and SSIS packages picked from the catalog\. Unsaved Agent documents survive a restart like unsaved queries\.
- **Job steps as a flow:** Flow draws a job's steps as a graph of where each goes on success and on failure, warns about steps that never run, loops and a last step that would fail the job, and lets you rewire steps by dragging\. It can also replay a run from History or follow a running job step by step\.
- **Job history and logs:** A job's History shows its recent durations against its usual time, each run's steps, the failed step's message, and a running job live\. Log File Viewer shows the history of several jobs and SQL Server Agent's error logs, with filters, Delete History and Recycle\.
- **Schedules:** Edit a job's schedules with SSMS's fields or presets such as Weekdays at… and Every N minutes, read back as a sentence with the next five runs\. Manage Schedules lists the server's schedules, and its Timeline draws the next 24 hours or 7 days and flags jobs that overlap\. Next run times match what SQL Server Agent computes\.
- **Create Job Like This:** Copy a job with its steps, replacing names, commands and paths across the copy with a preview, and choose whether each schedule is shared, copied or left out\. Create several… turns the copy into a table with one row per new job, filled by hand, pasted from a spreadsheet or named by a pattern\.
- **Alerts, operators, proxies and credentials:** Each opens in its own tab\. Alerts fire on an error number, a severity or a performance counter; operators set addresses and pager duty and can send a test e\-mail; Operators and Notifications edits every alert against every operator in one grid, and Add recommended alerts… creates the usual ones\. Proxies set their credential, subsystems and principals and list the steps that use them, and a credential's password is sent once on Save and kept nowhere\.
- **SQL Server Agent Properties:** Agent Properties sets auto restart and the job history limits, shows how long each job's history lasts under them, and deletes history older than a chosen age\.

#### Integration Services

- **SSIS runs in one document:** The Integration Services document now drills down in place, from the catalog's operations to a package's runs and a single run, with Back and Forward\. A run's page shows where it failed, a task timeline against each task's usual time, the events it logged, its first error, and its messages in a filterable grid\.

#### Google BigQuery

- **Google BigQuery:** Varia now connects to BigQuery beside SQL Server, signing in with the Google credentials you already have; Varia keeps no Google secret\. SQL Server\-only features are hidden on BigQuery connections\. Help › Getting Started has a new guide, "Connect to BigQuery", and the BigQuery documentation lists what BigQuery support does not do yet\.
- **Connect to BigQuery:** Connect's Server type chooses SQL Server or BigQuery\. Sign in with gcloud credentials, a service account key file or identity federation, then pick the project and default dataset from the ones you can see; Advanced sets Maximum bytes billed and a service account to impersonate\. Star any project you can read, such as bigquery\-public\-data, to browse and search it beside your own\.
- **BigQuery in Object Explorer:** A connection lists its projects and datasets, down to tables, views, routines, models, columns and STRUCT fields, all from BigQuery's free metadata calls\. Preview Rows shows a table's first 1,000 rows without a billed query, Script As writes scripts, and Properties and Peek show a table's size, partitioning, clustering, columns and labels, or a view's or routine's definition\. A chip on the connection counts your running jobs\.
- **GoogleSQL editing and IntelliSense:** BigQuery queries get GoogleSQL highlighting and signature help, and completion and hover from the Search Objects index that run nothing in BigQuery\. Completion ranks billing, starred, recent and other projects, jumps to a table in any project as you type after FROM, and knows aliases, WITH names, STRUCT fields, date\-sharded tables and pseudo\-columns such as \_TABLE\_SUFFIX; a table that is not indexed yet has its schema fetched free on demand\. F12 and Alt\+F12 open a view's or routine's SQL, and Move Commas works in GoogleSQL\.
- **BigQuery in Search Objects:** A connection is indexed as it connects, from free metadata calls: names within seconds, then columns, view text and routine bodies, across every project you can access \(up to 500 by default\), billing project first, paced at BigQuery's own API limits\. DDL you run updates the index once its job ends\. Results show their details and offer Reveal in Object Explorer, Preview Rows, Script As and New Query\. An option reads a large project's details with billed INFORMATION\_SCHEMA queries instead, after a free estimate\.
- **Cost estimates before you run:** A chip beside Execute shows what the query will process and cost, from a free dry run as you pause typing, and turns amber above the cost threshold; the same dry run marks BigQuery's errors in the editor\. Execute asks before running a query estimated above the threshold \(10 GiB by default\)\. Tools › Options › Query Execution › BigQuery › Cost and each connection's Advanced Properties set the prompts and limits\.
- **BigQuery queries and scripts:** Execute runs the query as a BigQuery job and shows its rows in Query Output under the same limits as SQL Server; Messages report the job, bytes processed and billed, cost, slot time and cache use\. A script shows each SELECT's rows as soon as that statement finishes, and \#Name="…" markers name its results\. Each query tab keeps its own BigQuery session, so temp tables, variables and transactions carry from one Execute to the next, and closing asks to Commit or Roll Back an open transaction\. Results of 20 MB or more are read through the Storage Read API, compressed and free\.
- **BigQuery results larger than memory:** A result too large for the result memory budget stays in BigQuery and is read as you scroll, free, instead of being truncated\. Sorts, filters and a column's value list run as queries over it, after the usual cost prompts\. Copy and Save Results As work on it, Save streaming every row to the file, and Load into memory or Load Sample… brings it, or part of it, into memory, where Searching, profiles, Pivot and Compare work\. An expired result offers Re\-run of its own statement\.
- **BigQuery jobs outlive the backend:** Restarting the SQL backend, reloading the window or a crash no longer cancels a running BigQuery job, and a restored tab re\-attaches to its job and shows its results\. Closing a tab whose job is running asks whether to cancel the job or leave it running\.
- **BigQuery Job History:** Job History lists a project's jobs live from BigQuery's free job history: state, statement, user, duration, bytes, cost, slot time and errors, for your jobs or all users, with filters\. Open Results, Re\-attach, Open SQL, Re\-run, Cancel Job, and copy a job's ID or Console link from its menu\.

### Changes to everyday use

#### Workbench

- **Document tabs above the query bar:** Document tabs now sit above each query's own bar, so switching between queries and other documents no longer moves them, and each split group controls its own server, database and execution\. Tabs are slimmer, and a colored connection tints its query bar and shows its display name\.
- **Object Explorer server bands:** Connected servers show as two\-line bands, with the name and environment above and the host, version, login and live status below, also while pinned at the top when scrolling\. Connection colors are a soft wash instead of a thick stripe, the header stays on one row with a ⋯ menu, and nested rows have indent guides\.
- **A calmer Results toolbar:** White space and Sort text by are compact menus that show a chip only when not at their default\. In Results as Tabs, a lone table moves its row count and Save Results As onto the result tab strip, and numeric columns are right\-aligned\.
- **A calmer look:** Resting outlines are softer, scroll bars are thin and themed, and selects, fields, buttons and splitters behave the same across query bars, Connect, Options, inspectors and execution plans \(splitters take Shift\+Arrow and reset on double\-click\)\. The status bar groups its items and shows one connection label instead of Ready and Connected, and narrow Object Explorer and Results panes wrap their tools onto a second row\.
- **Floating groups are replaced by windows:** Query editors and panels no longer float inside the main window; split them into editor groups, or move them into a window of their own\. Saved layouts and sessions with floating groups open with those groups docked, nothing lost\.
- **Animations play unless you ask Varia to follow the system:** Menus, dialogs, hover fills and spinners now animate even when the operating system asks for reduced motion\. Turn on Tools › Options › Environment › General › Reduce motion when the system asks to follow it again\.
- **The window reopens where you left it:** The main window opens at the position and size it was closed at, maximized if it was, or on the nearest display when that place is no longer on a screen\. On Linux under Wayland, only the size and maximized state come back\.

#### Object Explorer

- **Expanding shows the children:** Expanding a node scrolls to show as many of its children as fit, without scrolling the node out of view\.
- **Auto\-expand single children:** Expanding a node whose only child can expand keeps going down to the first node with more than one child, never into a System folder\. Turn it off with Tools › Options › Environment › Object Explorer › Auto\-expand single children\.
- **Reconnect without the dialog:** Reconnect on a disconnected server signs in again directly when it can use the same account, and opens Connect with the server filled in only when you need to enter credentials\.
- **Ctrl\+F in Object Explorer:** With focus in Object Explorer, Ctrl\+F \(Cmd\+F on macOS\) jumps to its search box\. In the query editor Ctrl\+F is still Find\.

#### Results and memory

- **Results take less memory:** A result is now compressed as it loads, once it passes 1 MiB, so a single result can grow at least twice as large before it is truncated, and compressed results take about a third less memory than before\. Sorted and filtered grids are compressed too, and scroll without pausing\.
- **Copy and save have their own column header settings:** Results to Grid now has Include column headers when copying the results \(off by default\) and Include column headers when saving the results \(on by default\), so Save Results As writes a header row unless you turn it off\. If you had turned the old setting on, both start on\.

#### Find

- **Faster Find in Results:** Find skips the parts of a compressed result that cannot hold the text, searches only the rows that can still match as you type, and is about three times faster in accented and non\-English text, with the same answers as before\.

#### Comparisons

- **Comparison grids show only the compared columns:** Each row's header shows its kind, its − or \+ mark and its row number in its own result, so the Change, R1 and R2 columns are gone: a comparison can no longer be sorted or filtered by them and Copy leaves them out, while Save Results As still writes them\. A comparison's tab reads old → new \("Result 1 → Result 3"\)\.
- **Comparison colours show under the selection:** Only a changed row's changed values are coloured, and the selection, highlights and search matches in every results grid now lie over colours instead of replacing them\. Theme authors: selected cells use the new resultsGrid\.selectionOverlay and resultsGrid\.inactiveSelectionOverlay keys and search matches resultsGrid\.hitOverlay; resultsGrid\.selectionBackground and resultsGrid\.selectionForeground now colour only Table Designer rows, and resultsGrid\.inactiveSelectionBackground is no longer drawn\.

#### Search Objects

- **Search Objects holds more:** Definitions of 512 characters or more are kept compressed at about a seventh of their size, so far more of a large server's definitions fit, BigQuery objects' facts take a fixed 64 bytes each, and the index now keeps column and parameter types and keys for IntelliSense\. Statistics SQL Server creates by itself \(\_WA\_Sys\_\.\.\.\) are no longer indexed\.

#### Other

- **New profile file names, and 0\.9\.0 still opens its own:** Saved connections, remembered passwords, the reopened session and AutoRecover copies now live in new files, ready for other database engines\. The first start copies 0\.9\.0's files without changing them, so going back to 0\.9\.0 opens your connections and tabs as they were when you upgraded\.
- **Monaco 0\.58:** The query and step editors run on Monaco 0\.58\.0\.
- **Lighter Activity Monitor refreshes:** Recent Expensive Queries allocates less memory each time it refreshes\.

### Fixes

#### Query editor and files

- **Safer saves and reloads:** Save asks before replacing a query or plan file that another program changed, even when its size and date stayed the same, and after Recover Unsaved Queries reopens a query\. Text typed while Varia reloads a changed file is no longer replaced without asking, and a recovered file whose contents were deleted stays unsaved\.
- **A GO: label runs:** A line starting with the label GO: now runs as part of its batch, as in SSMS and sqlcmd; GO :, with a space, is still rejected\.
- **Toggle Brackets keeps JSON functions valid:** Toggle Brackets no longer brackets ABSENT in ABSENT ON NULL or RETURNING in the JSON functions, and now brackets a key before its colon \(JSON\_OBJECT\(\[k\]:\[v\]\)\)\.
- **A query never runs in the wrong database:** With SET NOEXEC, PARSEONLY or FMTONLY left on, choosing another database could run the next script in the previous one\. Varia now checks the change took effect, and if it did not, runs nothing and names the option to blame\.
- **Esc closes Peek in the query editor:** Esc now closes a Peek card opened by holding Ctrl \(Cmd on macOS\) over a name, and cancels an Alt\+F12 peek still looking the name up\.
- **Closing a query tab always closes its connection:** Closing a tab or disconnecting its server just as an execute, commit or plan started could leave its SQL Server connection open\.
- **Unsaved edits in large values and Table Designer are kept:** Closing a tab while a large JSON, XML or text value is still loading asks to save its edits, Save in Table Designer during Generate Change Script no longer strands later saves, and AutoRecover keeps up when an unsaved tab is renamed or changes server or database\.

#### Script As, Table Designer and Object Explorer

- **Execute To with an @RC parameter:** Script As › EXECUTE To on a procedure with a parameter named @RC, or one its collation treats as equal, now names the return code @RC1 instead of declaring @RC twice\.
- **Script As SELECT on a scalar function runs:** SELECT To on a scalar function always names its schema, since SQL Server rejects a one\-part scalar function call \(error 195\)\.
- **Table Designer follows the database's collation for column names:** The designer accepts column names the database tells apart, such as I and i in a Turkish database, and Save refuses names it treats as the same, such as Id and ID in a case\-insensitive one, before creating the table\.
- **Parameter defaults on a case\-sensitive server:** Object Explorer and Peek no longer show one parameter's default on another whose name differs only by case\.
- **Dropping a server below the last one:** Dropping a dragged server past the last server now moves it to the end instead of cancelling, and the drop line always shows where it lands\.

#### Backup and restore

- **The Backup Timeline offers only points it can restore to:** When a log backup is missing, the logs after it are no longer shown as covered or offered as restore points, and under Manual Selection the timeline and OK follow the checked backup sets\. Moving the point on a long history is also quicker\.
- **Faster restore planning:** Restore Database chooses its plan at once on a long or broken log chain instead of hanging for a minute or more, and plans much faster on large backup histories\.
- **Restore to a new database with CREATE DATABASE in master:** Restore Database no longer asks for CREATE ANY DATABASE, dbcreator or sysadmin from a login that SQL Server already lets restore to a new database\.
- **Restore checks it is restoring the backups you reviewed:** Before running and again before each backup set, Restore checks the set is the one its plan was made from, and stops if a job has overwritten the file meanwhile\.
- **Restore file paths and labels:** Restore Database and Restore Files look up per\-file paths correctly for logical names such as constructor, reject two MOVE destinations that are the same Windows path written differently, and label copy\-only log backups accurately\.

#### Connect

- **Save keeps a new connection:** Saving a connection that has never connected no longer loses it; it stays in History's new Saved group until it connects\.
- **Connect asks before dropping a new connection:** Closing Connect after filling in an unsaved connection now asks whether to save it, as it already did for saved ones, and Escape and Tab keep working after clicking Save, a star or Remove\.
- **Connection history keeps case\-distinct databases:** Connecting to a database whose name differs only by case, such as sales and Sales, or with an explicit 0 query timeout, no longer overwrites a favorite\.

#### Results and comparisons

- **Find in Results keeps the active match highlighted:** Stepping back to a match while more matches are still loading no longer leaves no cell highlighted or reports a failed search, and Find in a sorted grid no longer decompresses the whole result first\.
- **float and real values that show the same stay apart:** Two float or real values that differ beyond the digits the grid shows now sort in their true order, filter apart, count apart in the funnel and column profile, and show as changed in Compare\.
- **Empty text is not zero in a comparison:** Comparing a number column with a text column no longer treats empty text or other non\-numbers as 0, and the result is the same whichever way round you compare\.
- **Comparing very wide results no longer stalls:** With thousands of columns, the Compare menu no longer freezes and a comparison no longer spends seconds pairing columns\.
- **Grid sorting, JSON export and Column Profile accuracy:** Sorting character columns now matches SQL Server for SQL\_, Windows and legacy \_BIN collations, JSON export writes numbers near the largest double so they read back, and Column Profile histograms no longer collapse extreme ranges into one bin\. CSV export from local grids is faster on wide tables\.
- **Results polish:** The row\-size gutter highlights only true outliers, the empty Query Output tab list no longer shows a dot before a run, the Memory panel's Biggest results no longer cuts off tab names, and the note when the result memory budget fills shows a budget under 1 MB as "\<1 MB"\.

#### Search Objects

- **Definitions with tabs:** Search Objects highlights the matching line in a definition that contains tabs\.
- **Whole\-word and wildcard matches:** Whole\-word wildcard and regular expression matches are found when an identifier contains the pattern's ending more than once \(Order\.\*?Id finds OrderIdArchiveId\), and patterns made only of wildcards, such as \* or \*\*, match\.
- **Long definition matches are marked in full:** A definition match longer than its preview now has every character the preview shows marked\.
- **Search Objects after a stopped index build:** Stopping a connection's first index build no longer leaves Search Objects saying the server has no index; the index line reports the partial index and keeps Build index\.

#### Integration Services and Activity Monitor

- **SSIS Operations filters apply at once:** A kind, status, window or name filter in Operations reads the catalog again straight away instead of at the next update, and Folder, Project and Package match whole names unless Names start with is on\. Activity Monitor's filters apply at once too\.
- **SSIS errors and durations:** SSIS Operations reports the earliest error when a package fails with more than 50, and adds up a loop task's repeated runs before comparing it with its usual time\.
- **Activity Monitor's Wait categories:** Resource Waits no longer shows an internal Category ID column\.

#### Workbench

- **AppImage updates keep the working version:** If an updated AppImage cannot start, or stops within 30 seconds, Restart to Update puts the previous AppImage back\.

### Things to know

- **BigQuery bills its queries:** Metadata, previews, dry runs and reading results are free, but queries and scripts are billed by Google\. Varia estimates each one before it runs and asks above your cost threshold; an estimate can be low for scripts and external tables, and Stop cancels a job only as far as BigQuery allows\.
- **Saved search indexes on older Linux:** Saving Search Objects indexes needs glibc 2\.34 or later\. On older systems, such as RHEL and AlmaLinux 8, indexes are not saved between sessions, and the Memory panel says why\.
- **Unsigned builds:** Builds remain unsigned, and macOS builds are not notarized\. Your operating system may ask you to confirm that you trust the application\.

## [0.9.1] - 2026-11-16

A clearer Tools › Options in a window of its own, servers you can arrange that reopen as you left them, IntelliSense that ranks exact matches first, quicker Peek and new editor commands, and keyboard and multi\-column filtering in the results\.

### New and improved

- **A clearer Tools › Options:** Every page lines its labels, fields and lists up in columns, and longer pages group their settings under headings, such as Results to Grid's Grid display, Copy and save, Limits and memory, and Execution plan\. Units and hints such as "0 = no limit" sit beside the field, and searching a heading's name finds its settings\.
- **Options and About in their own windows:** Tools › Options and Help › About open in themed windows of their own that you can move anywhere, even to another monitor\. Options can be resized, opens at the size you last left it, and lets you keep working in the main window while it is open\.
- **Arrange your servers:** Drag servers in Object Explorer to reorder them, or use Move Up and Move Down \(Alt\+Up and Alt\+Down\)\. The order is kept across restarts\.
- **Object Explorer opens as you left it:** Servers that reconnect at startup expand only the nodes you had open when you closed Varia, instead of every server expanding\.
- **Quicker Peek:** Holding Ctrl \(Cmd on macOS\) over Object Explorer shows a zoom cursor on rows you can peek, and pressing it with the pointer already resting on a row peeks it without moving the mouse\. Releasing it keeps the card open so you can move into it\.
- **Toggle Brackets:** Ctrl\+\[ \(Cmd\+\[ on macOS\), the editor's context menu or Edit › Advanced brackets every name in the selection or the whole query, or takes the brackets off again where they are not needed\. Strings, comments, variables and keywords are never touched\.
- **Commas to front or end:** Move Commas to Front and Move Commas to End restyle SELECT lists, GROUP BY, ORDER BY, INSERT column lists, VALUES and parameter lists in the selection or the current statement, keeping trailing comments in place\.
- **Filter for Selected Values across columns:** Select cells in several columns, side by side or with Ctrl\+click, and Filter for Selected Values \(and Exclude Selected Values or Filter Between Lowest and Highest Selected\) adds one filter per column from the cells selected in it, and a row must pass every column's filter\.
- **A keyboard\-driven column filter list:** In the list Alt\+Down opens, Down moves from the search into the values, the arrow keys, Page Up, Page Down, Home and End move through them, Space ticks or unticks one and Enter filters\. Screen readers hear it as a list of checkable options\.

### Changes to everyday use

- **Peek from the query editor:** Hold Ctrl \(Cmd on macOS\) and rest the pointer on a table or other object name to Peek it in a card beside the name, as in Object Explorer\. Alt\+F12 opens the same card at the caret, and Ctrl\+click now opens a Peek tab instead of scripting the object; F12 still scripts it as CREATE\.
- **Room for documents that are not queries:** Activity Monitor, Properties, Table Designer, the SSIS pages and values opened from the results now fill the document area instead of sharing it with an empty Results pane\. The Results pane comes back at its size when you switch to a query; panels you moved, floated or popped out stay where they are\.

### Fixes

- **Connection labels update at once:** Changing a saved connection's name, color, environment or startup reconnect in Connect now updates its Object Explorer connection, query tabs and status bar straight away, without disconnecting and connecting again\. Connect no longer asks whether to use labels you just changed, and changes only those\.
- **No more lost connection edits:** Save moves to Connect's footer beside Connect and Cancel\. Closing Connect with unsaved changes to a saved connection asks whether to save them\.
- **Sorting a compressed result keeps it compressed:** Sorting or filtering a result that was compressed while shown no longer decompresses all of it afterwards, so the memory it saved stays saved\.
- **IntelliSense ranks exact matches first and brackets columns consistently:** A name you type exactly, in any case, is now first in the completion list instead of below names that only start with it, fuzzy matches or system objects, and it is no longer missing from the visible list\. Every column suggestion shows and inserts its bracketed name, so a column of the alias \`\[bob\]\` inserts \`\[bob\]\.\[columnName\]\` just as the list shows\.

## [0.9.0] - 2026-11-15

Organize, name and keep far larger results, see what is slowing your server with the rest of Activity Monitor, and pick up where you left off with restored connections\.

### New and improved

- **Results as tabs:** Show one result at a time with a row of result tabs, each with its own Table and Pivot view, or switch back to Stacked\. Go to Result \(Ctrl\+Shift\+O\) lists every result, Pivot and comparison with a filter, and Ctrl\+Page Up/Down, Ctrl\+1 to Ctrl\+9 and Ctrl\+Alt\+Page Up/Down move between results\. Each result's close button frees just that result\.
- **Named results:** Put /\* \#Name="Open orders" \*/ or \-\- \#Name="Open orders" before a statement to name its result\. The name appears on its tab and caption, in Go to Result, Compare, Pivot titles and suggested Save Results As file names\. The query runs exactly as written; where Varia cannot tell which result a statement returns, the Messages tab explains why the name was not applied\.
- **Pivots that belong to their result:** Each result owns one Pivot, drawn beneath it\. Building again replaces it in place without losing focus or column widths\. When you change a result's filters, its Pivot shows Out of date with Update, and small, quick Pivots rebuild by themselves\.
- **Compare popover and Keep Selected Rows:** Compare opens a small popover beside the grid to choose the other result, swap old and new and compare exact text\. Keep Selected Rows filters a grid to the rows you selected, as one removable filter\.
- **Progress and Cancel for long result operations:** Slow sorts, filters, profiles, Pivots and comparisons show their phase and percentage with Cancel in the results toolbar\. Cancel or Escape keeps the grid's previous order and rows\.
- **Discard results after execution:** As in SSMS, run a query without keeping its rows, for timing very large queries\. Plans and client statistics are still collected, and the status bar and the empty grid say that results were discarded, with a way to turn it off and run again\.
- **Activity Monitor, complete:** Blocking, Active Expensive Queries, Recent Expensive Queries, Resource Waits and Data File I/O join the Sessions grid, which now uses the results grid's sorting and filters\. Right\-click a session for Details \(statement, waits, transactions, tempdb use and locks\) or Kill Process, which asks first and explains rollback\.
- **Table Properties:** Open SSMS's Table Properties from Object Explorer or Peek: General, Permissions, Change Tracking, Storage, Security Predicates and Extended Properties\. Lock escalation, change tracking and extended properties apply in one transaction, and Script shows the same statements\.
- **View Dependencies and Go To Definition:** View Dependencies shows what depends on an object, or what it depends on, as a tree read as you expand it\. In a query, F12 scripts the object under the caret as CREATE to a new tab, Alt\+F12 opens it in Peek, and Ctrl\+click follows F12\.
- **Connections that come back:** Object Explorer connections and each query's server, database and attachment are restored after a restart or reload, and previously connected servers reconnect in the background unless you disconnected them\. Background reconnect never opens a browser sign\-in or runs query text\. Disconnected servers stay in Object Explorer, and Disconnect asks whether to keep or close the server's query tabs\.
- **Getting Started, About and release notes:** Read offline guides to connecting, querying and results, with your current shortcuts and interactive fictional examples\. About Varia shows the version, platform and update status, and Release Notes shows these highlights for the installed version or the one an update offers\.
- **Editor conveniences:** Hold Ctrl and turn the mouse wheel to resize the editor font\. New Query with sp\_help, sp\_who and sp\_lock in the command palette stand in for SSMS's query shortcuts\. Query tabs show the file name on one line and environment and session badges on a second\.

### Changes to everyday use

- **Much larger results:** Results can now use a quarter of the computer's memory up to 16 GiB \(it was 2 GiB\), half of it for one query\. Set your own Result memory limit or Maximum rows kept per execution in Tools › Options › Query Results; changes apply at once\.
- **Results take less memory:** A large result you are not looking at or using is compressed in the background, typically to a third or half of its size, so more results fit\. Nothing is dropped or written to disk\. A query that fills result memory first waits briefly while others are compressed to make room\.
- **Faster result operations:** Sorting, filtering, value lists, profiles, Pivots, Distinct Count, search and Compare are many times faster on large results and use several processor cores, shared fairly between operations running at once\. Changing only the sort no longer recomputes the column profile\.
- **Transpose is a view:** Transpose now turns the same grid on its side instead of adding a result, costing no result memory and following its sort, filters and selection\. Copy and Save Results As write what the transposed grid shows\.
- **New shortcuts for results:** Tabs is the default results layout\. Ctrl\+1 to Ctrl\+9 \(Cmd on macOS\) now pick query tabs and results like a browser's tabs, instead of SSMS's query shortcuts, which are in the command palette\.
- **Lighter search and startup:** Search Objects holds up to about 2\.4 times as many objects per megabyte, and Ctrl\+Q searches the same index, finding objects whether or not Object Explorer has loaded them\. Startup no longer starts IntelliSense for the untouched welcome query, saving about 110 MB until your first edit\.
- **Updated runtime and components:** The SQL backend runs on \.NET 11, shipped with Varia, so there is nothing to install\. Electron 45\.3\.2, Microsoft\.Data\.SqlClient 7\.1\.2 and other components bring security and stability fixes\.

### Fixes

- **Safer object actions and connections:** Delete a database now refuses to run if a different database has taken its name since the dialog opened\. Dependent documents such as Table Designer and Activity Monitor no longer follow a replacement connection by server name alone, and an edited session file cannot make startup sign in with Windows or Entra authentication unasked\.
- **Results you can rely on:** Save Results As JSON writes numbers with more than 15 significant digits as strings so other tools keep their digits\. A running query that fills result memory says so at once, with Stop query\. Compare handles results without key columns, the mouse wheel scrolls very large transposed grids, and result operations are refused cleanly when the computer is low on memory\.
- **Stability across platforms:** Execution timeouts on Linux and macOS stop queries on time, a busy Activity Monitor probe no longer reconnects every other live view, Linux updates no longer delete a newer download, and File › Open opens the files it can read when one cannot be read\. Script As handles ledger objects on Azure SQL Database and targets Managed Instance's real engine version\.

### Things to know

- **Results stay in memory:** Results are never written to disk\. Transposed views and Keep Selected Rows use at most 4,095 rows and say when rows are left out, and a result that fills its memory limit is truncated with an explanation\.
- **Some features depend on permissions:** Kill Process requires ALTER ANY CONNECTION and is never offered for Varia's own connections\. Recent Expensive Queries reads the plan cache only while its pane is shown\. Entra IntelliSense is not available yet\.
- **Unsigned builds:** Builds remain unsigned, and macOS builds are not notarized\. Your operating system may ask you to confirm that you trust the application\.

## [0.8.0] - 2026-11-10

Write SQL with connection\-aware suggestions, reshape results without running the query again, and see more of what your server is doing\.

### New and improved

- **SQL IntelliSense:** Get suggestions for tables, columns and other database objects, inspect identifiers with hover, and see SQL issues in the editor\. Refresh Local Cache updates the schema information when objects change\.
- **Filter results in place:** Use a column's funnel to choose values, search its value checklist, or filter by ranges, NULLs and duplicates\. Filters combine with sorting\. Search, copy, export, profiles and highlights follow the displayed rows; SQL is not executed again\.
- **Pivot and transpose:** Group displayed results and calculate counts, sums, averages, minimums or maximums in a new pivot result\. Transpose turns displayed or selected rows into columns\. Both outputs can be sorted, filtered, copied and exported\.
- **Activity Monitor Processes:** Inspect a live sessions grid with text and column filters, view chips, and switches for system sessions and Varia's own sessions\. Expand more than one overview chart at a time\.
- **Recover a closed query:** Reopen closed queries as unsaved, disconnected copies\. Create a query directly in an editor group, and see whether Execute will run your selection or the entire query\. The status bar also offers Go to Line and insert/overtype switching\.
- **More ways to work with results and errors:** Copy a column's name, fit columns with the keyboard, close results from their toolbar, and jump from a SQL error to its source line when the source has not changed\.

### Changes to everyday use

- **Quicker updates on Windows:** An installed copy in a folder you can write now prepares a downloaded release while you work\. Restart to Update swaps it into place\. Installations for all users continue to use the installer\. Restart verifies the downloaded file again before installing\.
- **Manual updates on macOS:** macOS builds tell you when a release is available and open its downloads page\. They no longer download an update that this unsigned copy cannot install itself\.

### Fixes

- **Tabs, Peek and everyday navigation:** Tab focus, renaming and overflow are more reliable\. Peek shows long definitions in a read\-only editor with Find and SQL hover, and remains usable in narrow panels\. Saved\-connection selection and Object Explorer recovery actions are improved\.
- **Results remain consistent as you reshape them:** Corrected highlight and comparison edge cases, filtered row counts and reuse of filter/sort results\. Numeric pivot sums retain precision up to 38 digits\.

### Things to know

- **IntelliSense uses its own connection:** Connected IntelliSense currently supports SQL Login and Windows authentication\. Entra IntelliSense is not available yet; query execution keeps its existing authentication support\. Query\-session temporary tables and uncommitted changes are not visible to the analysis connection\.
- **Results stay in memory:** Transpose uses at most the first 4,095 displayed or selected rows and reports truncation\. A pivot that exceeds its group or figure limits is refused with an explanation\.
- **More Activity Monitor panes are still to come:** This release adds the Processes grid\. Blocking, Resource Waits, Data File I/O and expensive\-query panes are not shown yet\.
- **Unsigned builds:** Builds remain unsigned, and macOS builds are not notarized\. Your operating system may ask you to confirm that you trust the application\.

## [0.7.0] - 2026-11-08

Explore execution plans, compare results, and arrange your SQL workspace around the way you work\.

### New and improved

- **Graphical execution plans:** Inspect Actual, Live and Estimated plans, open and save \.sqlplan files, and navigate with pan, zoom, fit, an operator outline and a properties inspector\. Available diagnostics include runtime counters, predicates, parameters, memory grants, spills and missing\-index details\.
- **Plan history and comparison:** Retain and pin plan snapshots, reopen them after executing again or closing a query tab, and compare retained or saved plans side by side\. Plan history lasts until the workbench window closes or reloads\.
- **Analyze the results you already have:** Sort by multiple columns without executing SQL again\. Search cells and columns, inspect column profiles and histograms, show row sizes and whitespace, and compare against a previous result\. Copy and export follow the displayed order\.
- **Arrange your workspace:** Split, stack and float query editor groups\. Pin queries on separate shelves and adjust shelf heights\. Move Object Explorer, Results, Messages or Execution Plan panels into their own operating\-system windows and return them to the main window\.
- **Inspect objects and find them faster:** Peek at supported objects' definitions, properties, columns, parameters, dependencies and top rows in a card or document tab\. Search Objects adds fuzzy matching, searches across connected servers and a details pane\.
- **Shortcuts, statistics and memory visibility:** Customize scoped keyboard shortcuts and supported mouse modifiers, with conflict handling, import/export and resets\. Client Statistics compares per\-execution counters, while the status bar shows search\-index and retained\-result memory use\.

### Fixes

- **Safer recovery and more reliable focus:** Preserve restored query text through renderer crashes and Windows session ends, protect newer external file edits when saving restored tabs, and improve docking, detached\-panel focus, tab overflow and workspace restoration\.

### Things to know

- **Plan capture depends on server permissions:** Automatic Actual plan capture requires Extended Events permissions\. Live plans require a supported server and profiling permissions\. Estimating a plan in the query session is an explicit action; the ordinary estimate uses a separate connection\.
- **Bounded, in\-memory analysis:** Results, searches, profiles, comparisons and plan history stay within memory limits\. Varia reports truncation, partial data and estimates\. Builds remain unsigned, and macOS builds are not notarized\.

## Earlier releases

Release notes for [0.6.0 and earlier](https://github.com/CDoughty08/varia-sql-manager/releases/tag/v0.6.0) are available on GitHub.

[Unreleased]: https://github.com/CDoughty08/varia-sql-manager/compare/v0.13.2...HEAD
[0.13.2]: https://github.com/CDoughty08/varia-sql-manager/releases/tag/v0.13.2
[0.13.1]: https://github.com/CDoughty08/varia-sql-manager/releases/tag/v0.13.1
[0.13.0]: https://github.com/CDoughty08/varia-sql-manager/releases/tag/v0.13.0
[0.12.0]: https://github.com/CDoughty08/varia-sql-manager/releases/tag/v0.12.0
[0.11.2]: https://github.com/CDoughty08/varia-sql-manager/releases/tag/v0.11.2
[0.11.1]: https://github.com/CDoughty08/varia-sql-manager/releases/tag/v0.11.1
[0.11.0]: https://github.com/CDoughty08/varia-sql-manager/releases/tag/v0.11.0
[0.10.1]: https://github.com/CDoughty08/varia-sql-manager/releases/tag/v0.10.1
[0.10.0]: https://github.com/CDoughty08/varia-sql-manager/releases/tag/v0.10.0
[0.9.1]: https://github.com/CDoughty08/varia-sql-manager/releases/tag/v0.9.1
[0.9.0]: https://github.com/CDoughty08/varia-sql-manager/releases/tag/v0.9.0
[0.8.0]: https://github.com/CDoughty08/varia-sql-manager/releases/tag/v0.8.0
[0.7.0]: https://github.com/CDoughty08/varia-sql-manager/releases/tag/v0.7.0
