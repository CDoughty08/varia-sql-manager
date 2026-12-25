# Changelog

## [Unreleased]

### New and improved

- **Each query tab remembers its results layout** across reruns until you close the tab or Varia. Switch between Tabs and Stacked, show white space, change text sorting or toggle Row Size independently. You can also open and resize Column Profile and Cell Preview in one tab, filter the profile to selected columns and close the preview without clearing other tabs’ pins. Set the defaults in Options.
- **Resize the messages under your results** by dragging the divider above them. Double-click it to return to automatic sizing. Each query tab keeps its own height.

### Fixes

#### Workbench

- **Consistent text in forms:** Descriptions, pager days and other fields in SQL Server Agent editors now use the same text size as the fields beside them, and multi-line boxes look and behave like every other input. **Getting Started** pages use the app's normal text size, with shorter lines, instead of larger text.
- **Clear keyboard focus:** Focus shows as the same accent ring everywhere, also on tabs, cards and lists that had a thinner one. The ring lies inside the control, so toolbars, workspace tabs and lists such as SSIS Studio's **Properties** no longer cut it off, and it is now visible on filled buttons such as **Connect**. Canceling a discard in **Recover Unsaved Queries** returns focus to **Discard Selected**.
- **High contrast shows what is selected:** With Windows contrast themes, open tabs, pressed buttons and selected rows stand out everywhere, including SSIS Studio, execution plans, deadlocks, Query Store, Connect, job properties, the pages of object dialogs and **Options**, and the command palette. Connection colors, status dots and chart legends stay readable, each outcome in SQL Server Agent job history has its own pattern, and the deadlock graph uses your contrast colors. The query editor and **Messages** use a light or dark high contrast palette to match, so text is no longer dark on black.
- **Links look like links:** Text links such as **Open in tab** in job history match the size of the text around them and keep their color when you point at them, without a gray box.
- **Lists and check boxes follow the theme:** Checked boxes in grids use the accent color, as in forms, and boxes line up with the text of their labels. The lists in **Select Schema**, **Select Database Owner**, **Select Objects** and **Select backup devices** show the selection in the theme's color. Pointing at a drop-down list no longer thickens its side edges.
- **Tidier dialogs:** Titles, text and buttons line up at one left edge, and the statements in **Confirm Production Execution** line up in columns. **Recover Unsaved Queries**, **View Dependencies** and **Filter Settings** open at their full width, so longer names and paths fit. A dialog opened from another dialog dims it lightly instead of turning the window almost black.
- **Colors that mean one thing:** SSIS Studio shows up-to-date blueprints in green and errors in red, and its search shows matches in the accent color instead of on a warning fill. Succeeded runs have the same color in SQL Server Agent and SSIS history, and Agent runs with an unknown outcome show as a gray outline. A short query keeps its syntax colors while the theme changes.
- **Buttons in the same order everywhere:** The button that does the work comes first and **Cancel**, **Close**, **Back** or **Keep Editing** comes last, now also in SSIS Studio, the SSIS Catalog editors, SQL formatting, query history and the results popovers. In **Options**, **Clear History…** stays in place and asks below it, so a double-click no longer clears your query history.
- **Chosen colors are clear:** The connection and solution color pickers mark the chosen color with a check mark, so it no longer looks like the focused one. The gray default swatch now shows the gray it stands for. The chosen tab color in **Options** has a neutral ring instead of the focus color.
- **Readable text comparisons:** Comparing scripts, job steps, query history entries and SSIS code now uses the same green and red as comparing results, in soft tints that keep comments and keywords easy to read. Colored signs in the margin, and a bar when the two sides are next to each other, show which lines were added or removed. Themes can set these colors.
- **One look for the chosen card in Options:** **Remote Execution Host** marks the chosen mode the way the color theme and tab style cards do, and a chosen card keeps its color when you point at it.
- **One look for headings and expanders:** Headings inside pages use one style instead of capitals on some pages only, and sections that open and close, such as **Error details** and connection folders, have Varia's chevron.
- **One spelling:** Messages, statuses and labels now say **Canceled**, **color** and **gray** throughout, and actions that open or wait for something end with a proper ellipsis. Plan history and plan comparisons show their status in words, such as "completed with errors", and so do the steps of an SSIS environment change, such as **Stopped**.

- **One search box:** search and filter boxes across pages, panels and dialogs now have the same look, with a magnifier, a
  button that clears them, and Escape to empty them. A second Escape then closes the dialog or menu as before.
- **Choices look like choices:** where a page asks for one of a few options, such as the server type in the Connect window,
  what Resource Waits, Data File I/O and TempDB & Memory show, the engine in Query History, Graph or XML source for a plan or
  deadlock, Pretty or Raw in Cell Preview, a BigQuery tab's session mode, or the script tier, comparison mode and list filters
  in SSIS Studio, the options sit together in one control that the arrow keys move through. Picking one no longer shifts the
  controls beside it. Where a change saves files, restarts something, asks a server or rebuilds a graph, such as the
  server type, the script tier, the source of a restore, the mode of an SSIS comparison, the runs in a job's history, the
  jobs in BigQuery Job History or Graph and XML source, the arrow keys only move and Enter or Space picks.
- **Consistent page tabs:** tabs in properties pages, Activity Monitor, the Deadlock Graph Viewer, the Connect window,
  Execute Package, a package run, job comparisons, Column Lineage, the SSIS editors and SSIS Remote Execution Hosts share one size and
  style, and selecting a tab no longer shifts the ones beside it. In high contrast the selected tab is filled.
- **Matching header buttons:** Refresh and its neighbors look the same at the top of the Deadlock Graph Viewer, Query Store
  and Query History, and Query Store and Query History show only their icons when the pane is narrow. Query Store's
  status and Refresh stay in view while its filters scroll. Table Properties now says Discard Changes, as Database
  Properties does.
- **Red only when something failed:** the summary tiles on the SQL Server Agent and Integration Services pages stay plain
  at zero, and a count of failures is red, with a red outline and an icon. The SSIS solution overview uses the
  same tiles.
- **The same zoom buttons on every graph:** execution plans, deadlock graphs, job flows and the SSIS package comparison all
  offer zoom out, the current percentage, zoom in and fit, in that order. Choose the percentage to go back to 100%. In a
  narrow SSIS comparison the legend shrinks to its icons, so the buttons stay in view.
- **Clear messages when nothing is selected:** schedules, job runs and compared steps, search results, BigQuery jobs and plan
  stages, plan operators, table columns, Integration Services messages, SSIS comparisons, deadlocks, Query Store, Query
  History, Column Profile and Cell Preview all say what is missing and what to choose, in the same style. A schedule filter that matches nothing offers to clear it.
- **Query Store says which server it is on:** its tab names the database and then the server, and the start of its toolbar names
  both, so the same database on two servers is easy to tell apart. Its chart tooltip is now the same size as Activity Monitor's.
- **Tab icons that differ:** Deadlocks, Query Store, Activity Monitor and Integration Services Operations each have their own
  icon, in tabs, menus and the command palette.
- **Every picker has a title:** lists that a command opens, such as Change Database and Insert Snippet, say what they are for.
  Describe Output Schema keeps its question about sending the document in view while you type. Insert Snippet shows
  each category beside the snippet, without a line above every row.

- **New queries are ready to type in:** New Query puts the keyboard in the new query even when a tab, not the editor, had it, or when the Query Editor panel was closed. Before, what you typed next went nowhere.
- **Panels keep their size:** Closing and reopening a side panel, docking it elsewhere from its menu or with the docking guides, or moving it to its own window and back keeps its width or height and leaves the other panels as they were: the editor gives or takes the room. A panel's tab dropped back on its own header changes nothing. While you drag a panel, the highlight shows exactly where it will land. Before, all of them were made equally wide.
- **Close All But This keeps pinned tabs:** Pinned queries stay open, as they do with Close to the Right and in SSIS Studio.
- **Hidden tabs are counted:** When a tab strip has more tabs than it can show, a count beside the New Query button says how many are out of view and lists them. The list, like the one behind **… more**, shows each tab's icon, environment, running, read-only and unsaved marks, and the arrow keys move through it.
- **Drop a tab anywhere on a strip:** A tab dropped on the empty part of a tab strip or on the buttons beside it, its own or another group's, now lands last, among the pinned tabs if it is pinned, and the line shows where. Escape cancels a drag completely: before, a faded tab and highlight stayed until you let go, and the tab could still move. The docking guides show through the tab you drag.
- **Clearer, steadier tabs:** The tab with the keyboard has a visible outline in every tab style, and a query's name no longer jumps up when the query first runs. The names of inactive tabs are easier to read: Inactive tab opacity now starts at 90 %, and a value you chose stays. The tab under the pointer is filled in every tab style. SSIS Studio's tabs follow the tab style in **Options** too, also in its separate windows. The line under a tab strip runs along its whole width.
- **PROD stays whole when disconnected:** A disconnected query's tab shows its environment, the connection's name as the query bar and status bar give it, and an unplugged icon. Before, the tab showed the server's address instead, and the word Disconnected cut the rest short.
- **Narrow splits keep the tab's name:** Editor groups no longer shrink until their tabs show no name, a very narrow tab hides its pin button to make room, and the dividers between groups still move in a small window.
- **One question for many unsaved queries:** Close All, Close All But This and Close to the Right list the unsaved queries once. Check the ones to save; the others close without saving. Select all shows a dash while only some are checked, here and in Recover Unsaved Queries. Cancel keeps everything open, also when only one query is unsaved. When the last query closes, the keyboard moves to New query; in SSIS Studio, to Solution Overview or Open Solution / Project.
- **Query windows have one row less:** A query's own window no longer repeats its name above the tabs. The button that moves the window back is at the right end of the tabs, with an icon that shows a window going back in; drag it onto another window to dock there.
- **Close a tab and keep typing:** Closing a tab with its X leaves the keyboard in your query, or moves it to the next one when you close the query you are in.
- **Middle-click closes a tab:** In SQL Workbench, SSIS Studio and query windows, a middle-click on a tab closes it, asking first when it has unsaved changes. To avoid closing one by accident, choose a modifier key for it under **Options › Environment › Shortcuts**, in the Mouse view.
- **Query windows show the connection as the main window does:** A green dot and the server's name replace the plug and the word Connected at the left of the status bar, and the name stays readable in the smallest window, where the line endings and encoding give way to it.
- **Quicker layout dialog:** Save Window Layout starts in the name and Load Window Layout in the list of saved layouts, and Enter saves or loads. The dialog no longer changes size, the button you pressed keeps the keyboard, and it says how to move panels. The command palette now finds every menu bar command by the name its menu shows, such as these two, Reset Window Layout, Close All Documents, Quick Find and Quick Replace, and Split Editor Down has an icon as Split Editor Right does. The View menu uses the same names as the Window menu: Save, Load and Reset Window Layout, and they no longer share Toggle Output Position's icon.
- **Tidier edges around tabs and panels:** Renaming a tab shows one complete frame, the message in an empty editor sits in the middle, and the foot of a narrow Object Explorer shortens to whole words such as **1 connected**, and in the narrowest pane to a green dot and the number of connected servers. The query editor panel's menu says **Close Query Editor Panel**, so it is not mistaken for closing one query.

- **A title bar that stays put:** Switching between SQL Workbench and SSIS Studio, or opening your first connection, no longer moves the workspace switcher, the search box or the Connect button. On Windows and Linux, the Query menu is dimmed in SSIS Studio instead of removed.
- **Zoom in at any window size:** The workbench always fits its window. Before, zooming in with a small window made the whole page scroll, with half the status bar covered and buttons past the right edge. Now the title bar and the status bar leave out the less important items first, and the menus still have every command. Your database, the memory figure and the notification bell stay in view the longest, also with an environment tag or an open transaction, the server's name stays while there is room beside the database, today's BigQuery spend shrinks to its icon before the project and dataset lose their room, and SSIS Studio's status bar keeps the solution's trust state.
- **Panels keep the width you gave them:** When you zoom out or widen the window, every panel has its own width back, also after a restart, when you closed it meanwhile or when it only made way for another you widened. SSIS Studio's panels share the room of a narrow window, and in a narrow Solution Explorer the buttons beside the search box move below it, so you can still read what you type.
- **Query windows keep working beside SSIS Studio:** A query in its own window keeps Execute and its other buttons while the main window shows SSIS Studio. Before, they went gray until you used that window.
- **Each status bar describes its own window:** While you work in a query's own window, the main window's status bar keeps showing the connection, line and column of the query you see there.
- **A steady notification bell:** The bell in the status bar is always there, dimmed when there is nothing to show, so a notification that comes or goes no longer moves the line, column and memory beside it. While you keep notifications hidden, their number has a badge.
- **Switch workspaces by keyboard:** The first switch to SSIS Studio with its shortcut puts the keyboard in Solution Explorer, and the arrow keys on the workspace switcher stay on its tabs, so you can go back and forth. The open workspace's tab also keeps its color under the pointer.
- **See a query's progress from SSIS Studio:** While any query runs, also one in its own window, the SQL Workbench tab in the title bar shows a spinning ring. Once a query in SQL Workbench itself has finished, the tab shows a dot in the accent color until you go back.
- **Notifications make room:** A notification moves above an open status bar panel, such as Memory usage, or beside one as tall as the window, instead of covering it, and its buttons work at the first click there.
- **Your login from the start:** The status bar shows your login as soon as a query is connected. The first Execute adds only the session number, so the database name no longer jumps.
- **Nothing moves between documents:** With the query window status bar turned on, going from a query to Activity Monitor or another page keeps the bar's row, so tabs and results stay where they are. A connection color no longer nudges the text of the status bars, and the lines between the status bar's items have the same space on both sides.

#### Connections

- **Typed connections show their saved labels:** typing the server and sign-in of a saved connection fills in its name,
  color and read-only choice along with its environment. Cancel no longer asks to save changes you did not make, but
  does ask about a name you typed before the server, and Connect no longer offers to clear those labels. Going on to
  another saved connection shows that one's labels, saved or not, so neither Save nor Connect writes one connection's
  name, color or production tag over another's. A server that is still connected shows its labels after you remove it from
  History too. Typing the project of a saved BigQuery connection also shows its saved location and maximum bytes billed, which
  Connect, Test Connection and Save then use unless you change them, and an environment you clear there stays cleared.
- **A steady Connect form:** typing a password, checking Remember password, loading databases, projects or datasets and
  changing the server type no longer move the fields, in a narrow window too. Only an error, or a very long BigQuery
  account name, may take more lines. What Save does with the password is now said under Remember password.
- **Why Connect is off:** when an Advanced value is out of range, the reason shows above the buttons on every tab, and on each
  button it turns off. Saving a BigQuery connection from the closing question then takes you to that value, as for SQL Server.
- **Warnings that look like warnings:** warnings in the Connect dialog have a warning color and icon, a list that could not be
  loaded and a password that was not kept included, and a folder name that is taken says so right under its field.
- **Reconnect All brings your pages back:** Activity Monitor, Query Store, Properties and the other open pages of a server
  work again after Reconnect All or connecting a folder, as they do after Reconnect. Query Store, Recent Deadlocks and
  BigQuery's Properties and Query Plan tabs now come back after Reconnect too, a Fleet Job Activity Monitor opened for
  selected servers picks them up again, and Activity Monitor offers Reconnect… while its server is disconnected,
  which leaves the keyboard on its page.
  Comparisons of two objects or two jobs, and SSIS candidate tabs opened from a job step, still need opening again.
- **Honest connection dots:** a server that is still connecting or disconnecting shows a gray ring in Object Explorer, not
  the green dot of a connected one.
- **The restart notice gets out of the way:** once every lost connection is back, the notice closes by itself. A server
  lost in an earlier restart and still disconnected keeps it open too, unless you dismissed that notice. Its report
  stays behind the status bar until you dismiss it. When you dismiss it or use one of its Reconnect buttons, the keyboard
  goes back to your query or page. The next notice counts only what its own restart took. While the backend is not
  responding, the status bar turns amber like the notice, not red.
- **The right reason for a new session:** after you disconnect and reconnect, Messages says the old session ended because
  you disconnected, not because the SQL backend restarted.
- **One question for a whole folder:** Disconnect Folder and Disconnect Selected ask once, listing every server with its
  query tabs, and Cancel leaves all of them connected and a running Connect Folder at work. Connect Folder is off when
  there is nothing left to connect.
- **A shorter Disconnect prompt:** it lists the affected tabs and says in one line what each choice does. Keeping the tabs
  is the highlighted choice. Disconnect and Close Query Tabs now also closes the tabs whose running query it canceled.
- **Moved servers stay in sight:** a server dropped on a collapsed connection folder opens the folder and stays selected.
- **Colors shown as colors:** Use selected connection details? shows a color as its swatch and name, not as a code.
- **A status bar that holds still:** nothing moves in the status bar when you dismiss the backend's notice. Dismissing the
  last notification puts the keyboard back in your query.
- **Tidier spacing:** folder arrows in Object Explorer line up with those of servers outside a folder, and Connection
  Environment has a gap between its note and the Environment field.
- **BigQuery's Advanced tab matches SQL Server's:** Reset is off until something is set, and notes line up with the fields.
- **Clear notes in Connect:** changing an expired password says what is wrong once, beside the fields, and keeps its buttons
  in view. Old messages go away once they no longer apply.
- **Select all shows a partial choice:** in Recover Unsaved Queries, the box in the header shows a dash while only some
  queries are selected.
- **A steadier About Varia:** the links stay in place while an update downloads, the button no longer crowds the progress bar
  or shows an arrow while Varia works, and the window fits its content without a scroll bar. A long update error
  no longer narrows the text and links either.

#### Query editor

- **The query keeps the keyboard:** Dragging a divider, clicking a blank part of the status bar or query bar, choosing
  from the **Plan** menu, unlocking a read-only tab, and committing or rolling back an open transaction all leave you in
  the query, so typing and Execute carry on. With queries side by side, using the other one's buttons or output divider
  takes you to it. If a commit or rollback you started from the keyboard fails, focus returns to its button, or to the
  query when its session is gone.
- **Select All selects the query:** With the focus on a bar around the query, or on nothing, Ctrl+A (⌘A on macOS) and
  **Edit › Select All** now select the active query, not line numbers, placeholders and other labels across the window.
  In release notes, a message and other text you can only read, they select that text alone.
- **A steady query bar that fits narrow windows:** Selecting text, starting a query, its growing time and an
  open transaction no longer push the other buttons sideways, also in a split, and Execute and Cancel swap without fading
  through an unreadable color. As the window or a split gets narrower, the least important labels go first, so
  server and database names stay in their box, buttons stay easy to click, Execute keeps its word for longer and a
  BigQuery estimate keeps its price beside **Parameters**.
- **See what will run:** The execution scope is plain text for the whole query and a filled label when only a part of
  it, or both engines, will run. Where the bar has no room for it, an amber ring around Execute says that only the
  selection runs. With queries side by side, each bar shows its own query's selection, also the one you are not in.
- **Checks and prompts no longer look like running queries:** While Varia checks a query's safety or estimates its
  cost, or a safety, Run Mode or cost question waits for your answer, the query bar shows a neutral Cancel without a
  timer, the status bar keeps its usual color, the tab says what the query waits for, and Query Targets and a server
  dragged onto the query say why its servers cannot change. Closing or disconnecting such a query no longer says that it
  is executing. The time starts when the query is sent. A typed confirmation starts with an empty field that no longer
  shows the name to type in gray.
- **Each blocked statement explained:** In a read-only tab, a refused run puts the caret on the first blocked statement
  unless you have moved on to something else, and **Next blocked statement** describes the one it moves to, with its line
  and its place among them, such as `Line 3, 2 of 2`. Queries for several servers do the same.
- **Buttons that hold still:** Commit, Roll Back and Copy ROLLBACK stay in place while a commit or rollback runs and
  after it fails, and the **Read-Only** button keeps its size when it turns red. In the **Plan** menu, an option that is
  on shows its check mark, and only the row you are on is filled.
- **Help that stays out of the way:** Function help opens below the line near the top of the editor instead of covering
  the query bar, and holding Ctrl (⌘ on macOS) over a name shows only the definition card. In `SUBSTRING(name, 1, 3)`,
  the label for `1` now comes before the comma, beside its own value.
- **A clearer status bar:** It says **Disconnected** once, and its dot is no longer green while the active query has no
  connection. The open transaction indicator follows the server and database instead of pushing them aside. An error in
  your query no longer turns the status in the IntelliSense panel's title red; only the error count has the color.
- **Tidier popups in the editor:** **Format With Profile** wraps its descriptions, shows a profile's base by name and
  has one outline. The panel of **Next SQL Issue** (Alt+F8) shows no internal ID, error tooltips have an even footer
  with links in Varia's accent color, and the buttons in the Find box and the problem panel are full size and in line.

#### Results and output

- **A results toolbar that holds still:** Running a query again keeps **Results** and its toolbar in place, disabled until
  the first rows arrive, instead of taking them away and bringing them back. The keyboard focus stays in the toolbar,
  on **More results tools** when the tool that had it is disabled, and moves to **Messages** if the run returns no rows to
  show. Typing in the results search no longer pushes the other tools sideways. A short search text stays whole beside
  its count, and long totals are shortened (`1 of 103K`, `1 of 8` for columns), with the whole count in the tooltip.
- **Steadier columns on a re-run:** When a query returns the same columns again, its grid opens at the widths the last
  run needed, so the headers no longer jump when the first rows arrive.
- **Cut numbers say so:** A number too long for a narrowed column now ends in an ellipsis, so it cannot be mistaken for a
  smaller one. Column names do the same.
- **White space and Sort text by from the keyboard:** Both menus take the focus when they open, so the arrow keys, Enter
  and Escape work in them, and Tab goes on to the next control.
- **Readable headers while searching:** Column headers that a search dims stay solid, so rows no longer show through
  them as you scroll.
- **A steady column filter:** The filter popover keeps its size while its values load and as you type, and actions that
  would touch no value are off.
- **A waiting click gets an answer:** While a sort or filter is being built, clicking another sort or filter button pulses
  **Output progress** once, with reduced motion as a brief color, and those buttons say in their tooltips what they wait for.
- **The run summary stays readable:** The outcome and row count now stay beside the results toolbar while its tools fold,
  a run that ended with errors included, instead of shrinking to an icon. The end time goes first, then
  the duration, then the rows, and the tooltip keeps every fact, a BigQuery job's bytes and cost too. A running sort or a
  copy's notice does not fold or move a tool, and neither pinning a column nor showing white space folds the
  tools while the summary has room to give. To make that room **Export All Results to Excel** is the first tool to move
  into **More**. In a pane too narrow for one row it stays beside the view tabs, and in **Messages**, **Execution plan** and **Client Statistics** it has the second row, which leaves the view names more room. The time a run ended reads **at 22:44:51**, so it no longer looks like a duration.
  **Transposed** stays under the pointer when you press it, with **Headers** cut short beside it where room is tight.
- **Headers and result tabs keep what matters:** A pinned, sorted or filtered column ends its name or type in an ellipsis
  instead of cutting it mid-word under the pin, arrow or funnel, and with many results the tabs scroll sooner so the selected result's row and column counts stay whole.
- **One name for the main results tools:** **Cell Preview Panel**, **Column Profile**, **Row Size**, **Pivot Results**,
  **Compare Results**, **Choose Columns** and **Results as Tabs** now read the same in the toolbar, the menus and the
  command palette. The grid's menu fits the smallest window: **Copy Raw** moved into
  **Copy Special**, the display switches into **View**, the two commands that sort by a further column
  into **Then Sort**, and **Pivot Results** and **Update Pivot** into **Pivot**, which shows on cells and not on a column header. BigQuery items no longer show for SQL Server results.
- **Clearer results icons:** **Close Results**, **Hide output** and **Choose Columns** each have an icon of their own, so
  the X only closes a result's tab. **Highlight** in the grid's menu shows each color beside its name on Windows and Linux.

- **Errors you can read at once:** when the Messages strip under the results opens for an error, it starts at that error, so the message is in view and not only its number, however many messages came before it.
- **Side panels that answer the first click:** in a narrow output pane, the **Cell Preview Panel**, **Column Profile** and **Pivot Results** buttons are pressed only while their panel is open over the grid, and one click opens or closes it. **Word Wrap**, **Show White Space**, **Pin** and **Selected Columns Only** now show when they are on.
- **The keyboard stays in the results:** closing Column Profile, Cell Preview or Pivot returns you to the grid, so the arrow keys keep working.
- **Column Profile opens at your column:** the card of the selected cell's column is in view when the panel opens, and the list stays put once you scroll it. A menu you open while the figures load stays open when they arrive.
- **Find in Cell Preview shows what it finds:** the search box moves the value down, each match you step to stays clear of the box, and the number of matches shows at the panel's default width.
- **Cell Preview keeps still:** a cut or pinned value shows a **Truncated** or **Pinned** chip in the panel's bar instead of a line that pushed the value down. Click the chip for the limit, or for **Follow selection**. Column Profile's cards also stay in place when you list only the selected columns or its figures arrive.
- **True sizes for binary values:** Cell Preview gives the stored bytes of a binary value instead of the length of its hex text, and says "first" when Varia keeps only the start of a value.
- **Your cell stays in view:** opening Column Profile, Cell Preview or Pivot beside the grid no longer hides the selected cell.
- **Narrow panels name their cell:** the head of a narrow side panel shows which result or cell it is about before its own title.
- **Amber only for warnings:** the line under a Pivot, a comparison or a highlighted grid, and notices such as "Copied", are plain text unless something is cut, partial or out of date.
- **Steadier multi-server summaries:** every server's card shows its state in the same place, whatever the length of its name, and the summary, the output toolbar and the status bar agree on the rows a run changed.
- **Cell Preview says why it cannot format a value:** when **Pretty** is off, its tooltip gives the reason: the formatted value would be too large, it is nested too deeply, it was truncated, it is not valid JSON or XML, it is another kind of value, or a long pinned value has to be unpinned first. The language list keeps one width, so **Pretty** and **Raw** stay put as you move from cell to cell.
- **Query History's filters fit:** engines are now a list instead of three buttons, so every filter and **Reset** fits beside Object Explorer in a 1440-pixel window. A long server name is shortened, with the whole name in its tooltip, and no longer pushes the other filters or **Error details** out of view.
- **Tidier result tools:** in **Compare**, a result's row count is on the same line as its name. The run list and **Reset Statistics** in **Client Statistics** are as tall as the lists in the query toolbar.
- **One mark per server:** a multi-server query's tab and its target button show a small square for every server, gray for one without a color. The marks are no longer round, so a green one does not look like the online dot. The target list, the Cross-Engine panes and the Execute dialog mark servers the same way. The tab shows up to four squares and the button up to five.
- **Output tabs that stay put:** choosing **Messages**, **Execution plan** or **Client Statistics** no longer moves the tabs after **Results**. **Plan history** is now a button in the plan's toolbar instead of looking like one more tab, and is under the message while a plan is paused, released or unavailable.
- **Calmer output details:** only the number of errors is red in the line of messages under the results. An opened summary in Stacked goes straight to its servers instead of repeating the run's mode and outcome. A BigQuery job's details use the code font only for the job ID and table names. A narrow panel's title no longer runs into the result it names, and **Build Pivot** turns into **Cancel** without a flash of its old color.
- **Comparisons name both sides:** the comparison toolbar keeps the two result names and the match rule readable, and shortens or folds away its other controls first.

- **Smoother work with large values:** Cell Preview, and tabs opened from a cell, fill a value of many thousands of lines without pausing, moving sideways or wrapping again each time its line numbers gain a digit. Closing or switching to a tab with results takes less time before the editor responds.

#### Execution plans

- **More room for the plan:** the execution plan toolbar is now one row of icon buttons with tooltips, and the note about how an estimate was compiled moved into a chip in the output's header, so the graph gets the space they took. Its buttons stay in place while the plan loads.
- **Plans fit their pane:** a plan is fitted again when its pane changes size or you collapse or expand its branches, until you pan or zoom. After that, resizing keeps the part you were looking at in view.
- **Operator facts first:** select an operator and Properties starts with that operator. The statement's facts are in a section below it that you open when you need them.
- **Go to XML finds the operator:** in a plan saved as one long line, Go to XML now scrolls to the operator instead of staying at the start of the line, and the XML is where you left it when you come back from another tab. A deadlock report's XML scrolls sideways properly too.
- **A clearer small graph:** the minimap hides in a small graph and while the whole plan is in view, where it only covered operators. The tooltip of its button says why. Controls that only work on the graph are off while Statement SQL is shown.
- **Plan notices in a chip:** a note about the plan, such as text left out of a very large one, is now behind a chip in the toolbar instead of a strip that pushed the graph down. The chip is a warning when a plan could not be displayed, live sampling failed or part of a very large deadlock is left out, and it stays in view in a narrow pane, as the Missing Index chip, the filter and a deadlock's notices do.
- **Find the operator you want:** the outline starts each second line with the table and index instead of the database name, and operators with warnings have a warning icon there and on the graph. Pointing at an operator draws a gray line around it and no longer looks the same as selecting it. A count of one reads correctly (1 statement).
- **A minimap you can read:** operators are drawn as solid blocks, and a frame marks the part of the plan in view.
- **Deadlocks at a glance:** red now marks only the victim, with the same badge everywhere, and waiting locks are amber. In a small window the inspector moves below the graph sooner and leaves it more height, so the cards stay readable.
- **Tidier Plan History and plan panels:** the **Snapshot** list and the plan lists of a comparison match the text size and height of the buttons beside them, with space for the focus ring. Sections that open and close use the same chevron as the rest of the app, and the state of a running query is spaced evenly in a live plan.
- **Clearer Query Store questions:** Remove Plan, and plan changes in a Production database, ask in a popover at the button you pressed instead of adding a button to the row. The question says which plan is affected, Remove Plan's confirming button is red, Cancel has the focus, and tooltips use plain words.
- **F5 from the output:** F5 runs the query again while its results, messages or plan, or a popover opened from them, have the focus, as in SSMS. A click anywhere in the output is enough, and a plan button that turns itself off, such as **Expand all**, passes the focus to the graph. A shortcut of your own on F5 goes first there, and Options lists this one as **Query Output**, so you can remove it and keep F5 in the editor.

#### Object Explorer

- **Steadier Object Explorer:** Picking a second server for a multi-server query no longer moves the tree. The selection bar takes the place of the footer, and each check box the place of the server's icon. **Reconnect All** appears before the other buttons at the top, which stay in place. Searching moves the tree once, when the results arrive, selecting another server keeps the search area at its size while that server is searched, and the button beside the result count no longer jumps across, also in the Search Objects tab.
- **Clearer server rows:** A long server name keeps its end, so the nodes of a cluster can be told apart, and its domain moves to the second line, where it also stays while the server is disconnected; Connect's list of connections does the same. A connection with a custom name shows its address first. The running jobs badge is shorter ("3 Agent jobs"), so the address and SQL Server Agent's name stay readable in a narrow pane.
- **Selection you can trust:** Of the servers held at the edges of Object Explorer, only the selected one is filled. The server you have scrolled into no longer looks selected too. A selected server that is disconnected keeps a readable name there, also in high contrast.
- **Search says where it looked:** With more than one server connected, Object Explorer's search names the server its results come from. A regular expression that is not valid is reported once, with a red outline on the search box, instead of once per server.
- **Search details in the right size:** The details beside Search Objects use the app's normal text size, and the name of a column or job step stays visible when its table's or job's name is long.
- **Script warnings you can read:** When a script may be missing parts, for example because of permissions, the whole warning shows in a notification that stays until you dismiss it. Several warnings are listed one below the other.
- **Object Explorer rows that respond everywhere:** Right-clicking a row's arrow opens that row's own menu, not the menu of the row selected before, and clicking the empty space before a row without an arrow selects the row.
- **Search results you can tell apart:** In Object Explorer's search, a column shows its own name, with its table in the line below. A match inside a definition always stays in view, even in a narrow pane.
- **Search Objects from the keyboard:** The first Down arrow from the search box selects the first result and shows its details.
- **Tidier narrow panes:** In a narrow Object Explorer, tags such as PROD and status badges show whole or not at all, instead of being cut. A badge without room for its word shows its symbol and number, and the name takes the space that is left. A folder's item count shows only beside the folder's whole name, and its tooltip always says it. A filtered folder without room for "(filtered)" shows a filter mark on its icon instead. In the footer, how old the listing is stays whole, and a notice about slowed or waiting live status shows whole before it.
- **Details in the right place:** The list of more servers above or below opens next to the row you clicked, the Peek card no longer covers the status bar, and the outline around a focused tree is complete.
- **Group by Schema keeps your place:** Turning **Group by Schema** on and off again brings back the folders you had open and the row you had selected.
- **Filter Settings that stays put:** When a date is missing, **Filter Settings** no longer grows and moves its buttons. It says once what is missing, outlines that date in red and goes to it.
- **One name for one thing:** Peek and Properties use the same date format, such as 2026-01-31 14:05, and the same names: **Created**, **Last modified**, **Preview Rows** and **Space allocation**. Search Objects, Object Explorer's tooltips and the tabs of Agent jobs and credentials write those dates the same way. Properties has the same icon for BigQuery objects as for SQL Server, and **Restore / Clone at Time…** no longer shares its icon with **Copy Name**. With no connections, Object Explorer now mentions BigQuery as well as SQL Server.
- **Cleaner lines and calmer colors:** One line, in the connection's color if it has one, now lies between two servers in Object Explorer and above every server. The dots, tags and counts at the end of its rows hold still when the scrollbar appears, and the **PK** badge of a primary key is gray, as amber means that something needs attention.
- **Rename in place:** Pressing F2 on an object leaves its name exactly where it was, with its schema in gray in front, also in a narrow pane. Selected text in every text box now uses the theme's color, and right-clicking a text box whose text is wider than the box opens a menu that stays open.
- **Neater Peek and Properties:** The tab names in Properties are centered and line up with the content below. The Peek card has one **X**, which closes it; the button in its header shows and hides **Vitals**.
- **Clear outlines and marks:** The focus outline of a server with a connection color is now one color all the way around, and the outline of a search result follows the whole row. An offline or restoring database has a gray stop sign on its icon that you can recognize, instead of a speck.
- **Script progress in one place:** While Varia writes a script, or renames or disables an object, the status bar shows it with a spinner right after the connection, in the same place in SQL Workbench and SSIS Studio.

#### Object dialogs and designers

- **New Login guides you:** it opens with the caret in Login name. In New Login and Login Properties, when OK finds something to correct, that page opens with the field focused and marked; SQL Server Agent Properties opens the page too. New Login's buttons are framed, and the names of lists you cannot use are dimmed.
- **Dialogs stay still:** choosing an authentication, matching the passwords, a message, a notice or pressing OK no longer moves the fields. Messages show under the page, and a notice goes with your next edit.
- **A lost connection no longer costs you a form:** New Login and Attach Databases offer Reconnect and then go on where you were with what you entered, except passwords. If the connection went while OK ran, or SQL Server did not confirm Stop in time, the dialog keeps saying that the outcome is unknown until OK runs again, and a retry that cannot reach the server does not hide it. Every object dialog also says how to continue.
- **Runs are easier to follow:** a dialog with several steps lists them as it begins, then shows how each ended. Status words show in full, error messages have more room, and what you stopped has a stop icon in the warning color instead of looking like an error.
- **One look for object dialogs and property pages:** Status is the same colored label in every dialog, OK in Delete Object is red, and a dialog with one page has its connection and progress on one line. Database Properties, Table Properties, New Database and Restore share their headings, columns and labels, and show values you cannot edit in one way. Database Properties, Table Properties and New Database say True or False beside every switch, and the two Properties pages count your changes on **Apply**.
- **Clearer Attach Databases and server file picker:** Attach shows where a long path ends, and says "Reading the file…" only once you have chosen one. In the picker, an empty folder points to All Files when none of the chosen type is there, a folder you type the path of moves up to show what is in it, and the footer counts the folder you are in.
- **Restore keeps your place:** pressing Restore, and Cancel when it asks, leaves the page where you had scrolled it, and after a run it goes back to the section you were in. Restore Files and Filegroups asks you to check a file in a neutral line instead of an error, and checking one no longer moves the list.
- **Tidier grids:** New Database shows File Type and Filegroup in full for the files you add and lists its steps in the size of the text around them. Table Designer's column grid no longer shows part of a second outline, and rows fill User Mapping and Securables to the edge.

- **Table Designer stays still while it saves:** Saving, **Stop**, errors and "was created" no longer push the column grid down and back. What is running shows on the designer's toolbar, and how it ended shows in a notification: an error stays until you change the design, save again or dismiss it, and always names its table, also once you are in another tab. A very long pasted name or data type is shortened there, so the reason still shows. **Copy details** gives the whole message of a failed save. A created table has a **Read-only** label, and a design kept from the last session a **Restored** one, that say why. After **Stop** the keyboard is back in the grid.
- **Comparisons keep the layout you choose:** The side by side view in Query History's **Diff with Active Tab**, in **Compare With…** (with **Inline** off) and in SSIS Studio's comparisons now shows two columns at any width. Before, a narrower pane silently turned to the inline view while the switch still said otherwise. In SSIS Studio a narrow comparison starts inline, its switch says so, and it stays side by side once you choose that.
- **Query History's comparison fits its pane:** It follows the window's height, so its last lines can be scrolled to in a smaller window and no empty strip is left in a larger one.
- **Compare With… says which side is which:** Each side's heading sits exactly over its own script and follows the divider as you drag it. In the inline view the two headings are one, a line for each side. In a narrow pane the toolbar shows icons, with **Left** and **Right** on the two that open a query, instead of a scroll bar and a cut-off **Copy Diff**, and in the narrowest ones arrows at its ends reach the rest.
- **Quieter comparisons:** A script that fits its pane no longer has a solid gray bar down the right edge, only the marks of its changes, in **Compare With…**, Query History and SSIS Studio. **Inline** in **Compare With…** is now a switch that keeps its name and size, so the buttons beside it stay where they are.
- **Readable names in Table Designer's Properties:** In a narrow window the property names keep their room and the values give up the space. A long name such as **Regular Data Space Specification** wraps instead of being cut off.
- **Take Offline ends with its outcome:** Once the database is offline, the dialog no longer lists the sessions that were in it or warns about a rollback that has already happened.
- **Plainer list of sections:** The menu of all sections in Table Properties and the other object pages no longer marks some of them "off-edge".

#### Monitoring

- **See the latest queries in Query Store:** The dashboard's time windows now follow the server's clock. Queries that had just run no longer go missing when the server's clock differs from your computer's.
- **Session actions work while Activity Monitor refreshes:** **Details**, **Kill Process** and the plan commands no longer sometimes answer "Select a session first" when a new sample arrives just as you choose them.
- **Activity Monitor stays still:** when a sample fails, the Stale chip in the header opens the reason and says whether sampling goes on, and a pane says it in its status line. The answers to Kill Process and Stop Job are notifications. The tiles, charts and grids no longer move for either, the header's controls stay put when you pause, and the pane tabs stay put when blocking starts or ends. The tiles' small charts and the header's words line up.
- **Session Details over the monitor:** the details panel lies over the right side, so the charts and panes keep their size. Closing it returns you to the session you opened it from, **Escape** closes it from anywhere in the monitor, and Tab skips the controls it covers.
- **A splitter that moves:** Activity Monitor's two panes can be resized in ordinary window sizes, and a double-click on the divider, which now looks like the others, resets them. Each pane always shows its column headings and a row, and the page no longer needs a scroll bar in a 1440 by 900 window.
- **Paused and stopped monitors say so:** a paused or stopped monitor says when it was last updated instead of "Waiting for data", keeps the Stale chip when a sample had failed, and keeps showing what sampling cost. On a stopped one, Pause, Refresh Now, the plan buttons and the commands on a session are off with the reason, and the panes' old rows, their counts and the count on the Blocking tab go. Choosing a shorter refresh interval no longer marks the data as stale before the next sample is due. An ordinary disconnect no longer looks like an error.
- **Activity Monitor tiles and charts you can read:** each tile shows one short fact, such as "41.2 s longest" for a block, instead of a cut-off list; its tooltip has every figure. The figures of a row of tiles stand on one line at every window size, and the deadlocks button is beside its tile's value. **View as table** is in a chart's title row and shows several rows instead of one, with the chart's name kept whole beside it, and **View as chart** goes back.
- **Chart scales and tooltips you can trust:** a line chart's tooltip shows above or below the plot instead of covering the lines wherever there is room, in Activity Monitor, Query Store and BigQuery plans alike. In those and in a job's history, the top, middle and bottom of the scale are exact, different values in one unit, such as 4 MB/s, 2 MB/s and 0 MB/s.
- **Pane tabs and filters that scroll with arrows:** Activity Monitor's tabs and toolbars no longer grow a scroll bar or hide choices, and the selected one stays in view. Sessions' filter box and **Clear filters** are always in view. In a narrow pane the plan and snapshot buttons are icons, and in a very narrow one so is the filter box, which opens when you click it, so there is room for the choices.
- **Buffer pool snapshots ask in a dialog:** the question and its buttons are always in view, and the action is called **Capture Buffer Pool Snapshot** everywhere.
- **Resizable Query Store page:** drag the dividers under the query list and the plan timeline. When you choose another query, its timeline, plan actions and plan replace the ones before only once they are ready; those stay, dimmed, until then. Opening Script takes room only from the plan; its button stays highlighted while the drawer is open, and choosing it again hides the drawer.
- **One way to write the time:** Activity Monitor, Compare Plans and Plan History show 24-hour times, whatever your system's own format is.
- **Monitoring tabs named alike:** the page comes first, then the database and server, as in "Activity Monitor - server", "Deadlocks - server" and "Query Store - database · server". A tab too narrow for its name shortens the page's words first, so the server stays in view. Compare Plans tabs follow the same form. The Activity Monitor guide now names the tabs as the page does.

#### SQL Server Agent

- **Commands reach only the jobs you picked:** the job monitors select nothing on their own, and a job hidden by a filter or removed from the server leaves the selection instead of passing it to another job. A refresh on a busy server keeps the jobs you picked.
- **Job counts and commands agree:** the number of selected jobs no longer reads as none for a moment after a click or a refresh.
- **Right-click works as expected:** right-clicking a job always offers its commands, and right-clicking a column header offers **Sort** and **Fit Column** again instead of selecting every job. Ctrl+Space no longer selects every job either; Ctrl+A still does. F5 refreshes both job monitors.
- **Columns fit what arrives later:** columns in the live monitors widen when longer values come in and keep any width you set, and a value that is still cut ends with an ellipsis.
- **Steady job toolbars:** buttons and the job list stay in place as you select jobs or suspend them. In narrower windows, commands move into **More actions** instead of wrapping, and the notes at the toolbar's end no longer run over the buttons or get cut off.
- **Bulk changes keep the list in view:** Change Owner, Attach Schedule and Change Category now open under the job list, so the jobs you are changing no longer slide down, and the picked job stays in view above the form. In a small window an open **Last run** panel and the results of an earlier action make room for the form instead of hiding it, so Attach Schedule always shows a schedule to pick.
- **Agent messages no longer push the page:** saving or switching jobs, schedules, alerts, operators, proxies and credentials reports its result in one notification that names what it is about and goes when it no longer applies, as does a fix or link in Agent Overview that fails, and progress shows in the header without moving or shortening anything there. When a saved job or schedule cannot be read back, the header keeps saying so after the notification is dismissed, and a job just created is not offered for creation again. The title is now the last thing a narrow window shortens, and the path before it gives way in whole steps instead of leaving stray arrows; a job draws **Compare…** and **Copy to Server…** as icons there. **Create several** says in its header when the server is disconnected. Comparing a copied job with its source opens beside its button. A job or schedule kept from last session keeps saying so until it has been read again, and a warning says when kept changes were dropped because their schedule was deleted meanwhile.
- **Whole error messages:** when an error is too long for its notification, its tooltip and **Copy details** now have all of it, including what had already been done or undone.
- **The same commands in both job monitors:** Fleet Job Activity Monitor now has the toolbar, right-click menu and names of Job Activity Monitor, opens that menu beside the picked job from the keyboard too, writes empty values as NULL, and calls its settings **Refresh every** and **Servers read at once**. **Change Owner**, **Attach Schedule** and **Change Category** are in its **More actions** too, and open in Job Activity Monitor for the jobs' server.
- **Job Activity Monitor stays put when Agent stops:** a chip in its header says that SQL Server Agent stopped, with **Start Agent…** in its popover, or that the jobs could not be read again, with **Retry**. The buttons and the job list no longer move down for it.
- **View History says how many jobs it takes:** with more than 64 jobs picked, both job monitors gray it out and say why instead of showing an error afterwards.
- **A steadier Log File Viewer:** **Recycle** is now one menu that names the Agent and SQL Server logs, and its result and Delete History's no longer push the list down. **Delete History** speaks of one job when only one is checked. Buttons stay put as you choose logs, the title stays readable in small windows, the **Step #** box is no longer cut off, and messages use the free width of the list. While SQL Server Agent is stopped or the history cannot be read again, a chip in its header says so instead of a line that pushes the lists down.
- **Agent menus and wording that agree:** **Add Recommended Alerts…** is written the same everywhere; jobs have a single **Compare Job…**; everything under **New** has the same icon; **Send test e-mail** has an envelope icon; **Enable** has the same icon in the job monitors' toolbars as in the menus; and dates and button order are consistent. **Delete** now has a bin icon throughout Object Explorer.
- **A tidier Schedules list:** every row has the same height and lines up its text, so switching a schedule on or off moves nothing. The header counts schedules instead of calling them all shared, and the timeline hides its scroll slider when everything fits.
- **Icons after a restart:** Varia no longer starts without icons when it reopens straight into a job or another tab without an editor.
- **Create SQL Server Agent alerts and operators from the Agent node:** Right-click SQL Server Agent in Object Explorer and choose **New › Alert…** (SQL Server on Windows) or **New › Operator…**. The Alerts folder now offers **Add Recommended Alerts…**. These items never appeared before. Logins below sysadmin see the same items, and what they open is read-only with the reason.

- **A job's header is complete, true and still:** the last run's duration and the usual time show as soon as the job opens, without a visit to History, and **Last Run** and **Duration** always describe the same run. When a run ends, its outcome, start and duration appear without a Reload, also when it ended while the connection was lost or when **History** shows only failed runs. A duration not read yet is a dash instead of an earlier run's, and its tooltip says why: for example that the history could not be read, or waits for the connection. **Save** shows the number of changes after its name, and the buttons, facts and tabs no longer move when it starts counting, a tab is marked or a value arrives.
- **Reload asks before it discards:** in jobs, alerts, operators, proxies and credentials, **Reload** with unsaved changes now asks first, with the focus on **Keep Editing**. Without changes it reloads at once, as before.
- **A steadier Flow view that fits small windows:** a step editor that opens under the graph comes into view with the focus in it, the page scrolls with the mouse wheel, also over the step's command once its text has no more to scroll, and closing the editor brings the graph back. The graph fits itself again when Vitals, the step editor or a resized window changes its room, and stays where it is once you have moved it. The box that picks a run is now in the run's panel, so choosing **Run** moves nothing in the toolbar, and each step's outcome in **Steps of the run** sits in its own column again.
- **Tidier job steps:** deleting a step shows a notification with **Undo** that names what changed, in place of a banner that pushed the list down, and pressing Enter again no longer deletes the next step. **Undo** puts the focus back on the steps, and the buttons in other notifications also return it to your work when several notifications show. **On success** and **On failure** show their choices whole, in line with their icons, with any warning on full lines below them, and in a narrow editor nothing covers them. A Parse result goes away when you change the step's type. The retry sentence in **More options** fits on one line, its text boxes share one width, and AM is no longer cut off in time fields.
- **History names the step that failed:** a failed run no longer blames the last step that ran when an earlier one failed and the job went on. For a step that ran several times, the difference from its usual time shows once, marked as the total. The header, **Vitals** and the run's details show one usual time, the median of the last 10 successful runs, and the **Median** tile says that it is of the runs shown. In the chart, the median's label no longer covers the last bar, a few runs no longer fill the whole width, and choosing **Failed** leaves the key and the tab's count as they were. In a small window the run's steps stay readable, and the page scrolls.
- **Section tabs that say more:** after its name, a section with an error has a red mark, and one with only warnings an amber triangle. Narrowing a job, a table's properties or another document with sections keeps the current tab in view, and if you scroll it away, the button that lists the hidden tabs is highlighted. Widening it again removes the arrows as soon as every tab fits.
- **The keyboard focus stays where you work:** after creating or saving a job, alert, operator, proxy, credential or schedule, and after **Discard and Reload**, the focus stays in the document. Saving from a step's command keeps the caret where it was, so you can go on typing. A schedule you create has the focus in the list, and choosing **Blank job** or a job to copy in **New Job** puts it in **Name**. So does **New credential** in a proxy and **New operator** in an alert, and closing those fields returns it to the list or the button. Attaching, removing or copying a job's schedule moves it to that schedule in the list, and **Create several** keeps it from its first row through a row's full editor, each **Reset**, the review and the results. Closing the step editor in Flow returns it to the graph, and closing **Add Recommended Alerts**, **Agent Properties**, **Delete History** or **Recycle** returns it to the button that opened it. **Add Recommended Alerts** opened from another document leaves it in **Operators and Notifications**.
- **New jobs, alerts, operators, proxies, credentials and schedules open clean:** a required field asks for its value once you leave it empty or try to save, not as the tab opens, and the fields below stay in place when it does and when you choose **Create**. **Create** says in its tooltip what is still missing, as does a job's **Vitals**, also beside other problems, and a tab you have not touched has no unsaved dot and closes without a question.
- **Calmer schedules and Create several:** choosing a preset, a frequency or a day no longer moves the schedule's fields at any width or resizes the buttons, phrases such as "every 1 week(s) on" stay on one line, and a schedule's long name ends in an ellipsis, with the whole of it in its tooltip. On a job's **Schedules** page the search for shared schedules is under **Add shared schedule** and stays in place while you edit, as each schedule above it keeps to two lines and says there what stops **Save**, and a job without a schedule says so once. In **Create several**, **Paste rows**, **Fill names** and **Columns** open over the table instead of pushing it down, and a click in the table that closes them lands where you pressed; the paste box shows several lines, the **Check** column stays in view however many columns you add and shows as much of its message as there is room for, and the row lines are unbroken.
- **Tidier pages in SQL Server Agent:** labels and values share a baseline, section tabs are centered, titles no longer repeat the path, an alert, credential or job is titled by its name while it is still being read, and notes about features that Varia does not have yet are gone. Labels in **Add Recommended Alerts** and in an operator's **Delete** no longer touch their fields, and fields, checkboxes and facts share one column in operator, alert, proxy, credential and Agent properties. An existing credential's name reads as text, since it cannot be changed. A job comparison has the same header as the other Agent tabs, and its **Side by side** and **Inline** switch works at any width.

#### SSIS Catalog

- **All Executions keeps its place:** The preview has its side of the page from the start, so a double-click on a run opens it even though the first click already shows it, and while the list refreshes. The row you choose is previewed even when the list refreshes at that moment, and the preview has the execution page's header and buttons. Without a run to show, it says why.
- **Stopping a run moves nothing:** Stop Operation asks beside its button, over the page, stays beside it when the window's width changes, and takes the question back when you go to another tab or workspace. However the question closes, the keyboard focus goes back to the page, which stays as it was scrolled, and so it does after Retry on a message in the header. A stop on its way shows in the header, with Cancel behind it, and nothing beside it moves. Other messages about an operation, and a list that can no longer be read, no longer push the page down either.
- **Step through runs without losing your place:** Older run and Newer run are arrow buttons, the header's buttons take a row of their own where there is little room, and a running execution's number is always whole. With the arrows, and with Back and Forward, the run you leave stays on the page, dimmed, until the next one is read, and an arrow pressed again meanwhile steps on. The path at the top stays, and so does the keyboard focus. A running execution keeps the messages it streamed until then, and the focus stays on its messages when its live updates stop. The header then says so, with the reason and Refresh behind it. A list or package page you go to has the focus on its rows. The same holds from a run's own tab, where the next run opens in its own, and for Open in tab and Open beside, unless you go back to the page you came from first. The Details tab no longer scrolls the header out of view, and it lists its facts as the catalog's property pages do.
- **Statuses, times and messages are no longer cut off:** Operations leaves room for the longest status and a whole time, and an execution's messages for the names of the usual events, whatever the first rows hold and however long the list was out of sight, and a long task name no longer pushes the message out of view, in the narrower preview either. The catalog's lists widen when a refresh brings longer names, and a message filter moves no column.
- **Comparing executions is fair to both runs:** A duration is coloured as faster or slower only where both runs, or both runs of a task, finished their work, so a run that failed after 35 seconds is no improvement on one that took three minutes. The page writes durations and results as the run page does, so a run has one duration on both, and says how the runs differ, status first. Refresh is in its header only, the title and path are no longer repeated below it, and both check boxes read Changed only. The page and its copied summary write Environment in full, and a task found in only one of them says Only in baseline or Only in target.
- **A run history you can read and point at:** Anywhere in a run's column shows its card and opens it, and a run that failed within seconds has a bar you can see. No label covers a bar, runs picked to compare are numbered 1 and 2, and the heading says which runs it covers.
- **Operations works in a narrow tab:** The filters fold behind a Filters button that says how many are on, so most of the height goes to the rows. The keyboard focus stays on the filters or goes to their button or the list, whether you clear them, press a count or change the window's width. Choose another execution appears only with a preview open.
- **Operations says when it is disconnected:** After Disconnect and Keep Tabs the header says Disconnected, the counts are dimmed and dated instead of saying Now, and the filters turn off; a name you were still typing in one waits there. The buttons that would read another run turn off too and say why, and a page that was never read says Disconnected instead of Loading. No error is logged any more.
- **Filters no longer move when you choose one:** A filter's check mark has its own room or takes its icon's place, here and in Activity Monitor, Search Objects and the other panes with such filters. A task you choose on a run's timeline shows as a tag after the message filters, with one cross to take it off, and the filter that is on stays in view. The bar over the messages lines up with the cards and the grid, without a second line under it.
- **States and labels are easier to tell apart:** Failed runs in a package's list, and errors and warnings among a run's messages, are tinted as in Operations. A pressed count is filled, so a ring only ever means the keyboard focus, and the buttons that delete, remove or stop are in red. Clone environment is written like the buttons beside it. A warning you read beside the messages has an amber icon, not an error's red, and a section's heading is highlighted once under the pointer instead of underlined twice. Labels line up with their values in every property list, and on the catalog's pages the code font is only for names, no longer for identifiers and version numbers.

- **Clone and property override tables are visible:** Clone Environment shows its variables, with the fields for sensitive values and Skip, and Execute Package's Property overrides show their rows. Both were collapsed to nothing. Add override goes to the new row's Property path, also in a long list.
- **Execute Package holds still while you type:** The bar about missing values is gone. The header says how many values are missing; choose it to list them and go straight to a field. Ticking Environment, the first override, a preset's secret and a long preset name no longer move anything either, however narrow the document is. In a short document the page scrolls, so the parameters stay in reach with the Script drawer open. In a narrower one the state has a line of its own, so the server, folder and project you are about to run on stay readable, and no page's header cuts the last letters of a name while its path can still give way.
- **Descriptions no longer cover the field:** In property pages, the description of the field you point at or focus has its own place under the page instead of lying over the last rows.
- **Catalog forms work from the keyboard:** Add variable, Edit value, Edit property, Clone Environment, New environment, New folder and Edit binding open with the first field focused; the last four also when you open them from Object Explorer or the command palette. Choosing the button again goes back to that field and keeps what you typed. With two forms open on a page, focus goes to the one opened last. Enter submits, but an Enter still held from opening the form does not, and Escape closes the form and returns to its button. A form that opens after a slow read leaves focus where you have gone meanwhile, and the form stays in place while its change is saved. Catalog Properties takes focus once it has been read, as the other catalog pages do.
- **Resetting a secret asks first:** Reset to default, and Design default in Edit binding, ask before erasing a parameter's stored sensitive value, because the value cannot be read back.
- **Questions open in full view:** Removing a reference and the other catalog questions scroll into view, long names wrap instead of running under the buttons, and Escape returns to the button you used.
- **Even text sizes:** Values in property pages and the options on Execute Package's Advanced tab match the text around them.
- **Create Catalog points at the password:** When the passwords are empty or differ, the field to correct is marked and focused, and the reason shows beside OK. The dialog keeps its size and place whatever the answer.
- **One look for options you cannot change:** The label of a checkbox or radio button you cannot change now has the same grey across dialogs, for example Trust server certificate in Connect while encryption is Strict. Connect, Run on Multiple Servers, Solution Appearance, Create Catalog, Restore, Execute Package and the login and detach dialogs did not all show it.
- **Catalog errors in one place:** Catalog Properties and Operations show why the catalog cannot be read in the middle of the page, with Refresh where reading again can help.
- **A clearer Execute Package table:** The column headers stay while you scroll, parameters that need a value are as readable as the rest, the Required and Sensitive badges line up, and the tabs keep their width. The page no longer gets a white outline when opened from the keyboard.

#### SSIS Studio

- **Packages keep outside changes:** Saving an SSIS package, its variables, properties, data flows or connection managers no longer silently replaces what another program wrote to the file. Varia asks whether to overwrite, reload or cancel, for the native Windows editors too, and also checks open packages when the window gets focus.
- **Trusting an SSIS folder asks first:** Trust Folder now names the folder and waits for your answer, so double-clicking the favorites star can no longer trust it by accident. Connections can be tested once the folder is trusted, and refusals from before are cleared.
- **Clicking no longer opens tabs in SSIS Solution Explorer:** A single click selects and shows properties. Double-click or press Enter to open a package, script, connection or Project.params, and folders just open and close. The arrow keys now select too, with a clear outline on the focused row.
- **Menus for scripts and blueprints in SSIS Solution Explorer:** Right-clicking a script offers Open and, for a project's own script, Find All References; a blueprint offers Insert and Delete. Only the row you right-clicked is outlined, and deleting a blueprint asks first.
- **Readable names in SSIS Solution Explorer:** Row buttons appear over the row on hover instead of reserving space, so project and package names are cut far less often. The favorites star keeps its place when you click it, so a double-click no longer lands on another button.
- **Variables follow the open package:** The SSIS Variables pane shows the package whose tab is active. With unsaved edits it stays and highlights which package it belongs to until you save or discard them. In a narrow pane its Close and More actions buttons stay in reach.
- **SQL and script comparisons keep their height:** The code comparison in SSIS Semantic Diff no longer shrinks to a sliver after you switch tabs. Its headers show both compared names in full, and Local File mode says to pick two files.
- **The SSIS solution overview stays put:** Loading, unloading or unlocking a project no longer adds or removes buttons. Those that need a loaded project are disabled and say so, the keyboard focus stays on the card, and shared scripts and blueprints stay listed in Solution Explorer. Only Build & Deploy is highlighted, and the Projects tile counts what is loaded.
- **Keep Editing is the safe default in SSIS editors:** Closing an editor with unsaved changes asks in its button row, without moving the form. Keep Editing is highlighted and focused, and Discard is marked as the destructive choice, there and in Options. Discarding queries in Recover Unsaved Queries now starts on Cancel as well.
- **Steadier Find in Solution results:** Result rows in SSIS Studio have one height and one hover color, and the filter bar in SSIS Solution Explorer no longer lights up on hover.
- **Fresh blueprints are not Local Edits:** Checking for blueprint updates right after inserting a blueprint no longer reports local edits. Only real changes to the inserted tasks or components count.
- **Try a rejected password again at once:** After a wrong SSIS project password, the field keeps the focus with the text selected and the message says what happened. A rejected name in Promote to Shared Script does the same.
- **SSIS dialogs cover the whole window:** Blueprint, shared script, environment and similar dialogs opened from a package or script now dim and block the whole window, not just their own pane.
- **SSIS errors no longer push the page down:** Errors in SSIS Solution Explorer and Connection Managers show as notifications. A package name that is taken is explained only in the name dialog, and the message goes away as you type.
- **Solutions open in one step:** The SSIS solution tree appears complete instead of jumping as shared scripts and blueprints arrive, and connection managers are only reported missing once they have been read.
- **Properties and Column Lineage name their package:** Column Lineage shows which package it describes, and Properties does when that package is not the one in front, including when it is open in another window.
- **Restricted Mode is said once:** Solution Explorer has the notice with the Trust Folder button, the status bar repeats it, and the solution overview shows it only in its Workspace Trust tile. The button is called Trust Folder everywhere, and Solution Explorer's footer now counts loaded projects while the status bar shows the SSIS host, including when it is unavailable.
- **Plain words in the SSIS connection editor:** The password note and hints say what happens to a saved password, and badges in section headings are no longer in capitals.
- **Honest SSIS start page:** The start page no longer shows the .NET SDK and the SSIS runtime as ready without having looked for them.

- **SSIS designers fit half a window:** In a small window or after Split Right, Save, the Toolbox button and **More actions** stay in view in every designer toolbar instead of being cut off. The bar over a selected item moves its actions into **More actions** instead of wrapping over the diagram. The Toolbox starts closed where it would take most of the canvas, and its rows no longer overlap. The minimap hides on a canvas too small for it instead of covering the zoom buttons, and the buttons of both say why. A list too narrow for its choice ends in an ellipsis, with the full text in its tooltip. The card that offers a new event handler fits its pane instead of being cut off. **Add Variable** is always in view, also in a **Variables** pane docked at the side, where the filters get a row of their own, and the whole variables table fits at the default window size, with each scope shown once. In a narrower pane it scrolls sideways instead of cutting dates and buttons. The pane names its package whenever another tab is in front.
- **Diagrams stay as you arranged them:** An item you drop onto another takes the nearest free spot instead of pushing the others away, also quickly in very large packages. When a container grows, only the items it would cover move. A container collapses and expands in place, also after you drag it while it is collapsed, with its button at the start of the header, and expanding it again gives back the same picture. An arrow key moves a task in a container by one step instead of making it jump, and stops where the container meets an item that cannot make room. Tasks you add or arrange below a collapsed container stay below it when you expand it.
- **Find your place on the canvas:** Tasks, components, shared scripts and blueprints you insert are brought into view. A new event handler or another empty canvas opens at 100%, also in a narrow pane. A fitted diagram stays fitted when its pane changes size, clear of the minimap, and **Reset Zoom** brings back a diagram you moved out of view. A selected component is no longer faded by a column trace, and a connector you cancel with Escape no longer leaves its port lit.
- **More tasks and components can be edited:** The properties of Expression, File System, Send Mail and Execute Package tasks, and of components such as Aggregate, Sort, Merge Join and Row Count, now include their own settings, right after the general ones, and a Send Mail message can have several lines. A text too long for its task is refused with a message, and the earlier one stays. When something an item needs cannot be set here, such as the sort keys of a new Sort, the editor says so and where to do it. The first character you type into an editor window is no longer lost.
- **Send Mail and File System tasks run as designed:** Varia's own engine now sends the attachments and the priority of a Send Mail task, sets file attributes in a File System task, and follows expressions on whether a file is overwritten, where the message comes from and which paths are variables.
- **Variables and assignments in the Expression Editor:** The variables and parameters an expression can use are listed wherever you open the editor, not only from the **Variables** pane, and an expression of a task is evaluated with the variables of its own container, also right after you rename or move that container. A Data Flow you first open after such a change, before saving it, keeps its arrangement. The expression of an Expression Task and the initial and assign expressions of a For Loop are checked as assignments instead of being marked as errors. The lists below the preview no longer jump while you type, and an error is shown once.
- **Properties that are easier to read:** The connection of a task is chosen from the names of the connection managers it can use instead of an id. Property names have more room, all values line up, and rows have one height. **Properties** has the same header as Solution Explorer, and it comes back when you leave a Data Flow, unless you chose another tab yourself.
- **Toolbox filters that match what you see:** Filtering no longer lists items for a type or vendor name they do not show, the box has one clear button, and clearing it keeps the keyboard in the box. In the Data Flow Toolbox a double-click now inserts an item, as in the SSIS Toolbox, so a single click no longer adds a component by accident.
- **Right-click the canvas background:** It opens the menu of the canvas and clears the selection, instead of the menu of whatever was selected.
- **Calmer, clearer SSIS toolbars and windows:** Moving around a canvas no longer flashes "Saving", and the first edit no longer moves or hides toolbar buttons. **Run Selected** keeps its width, with the number of selected tasks in its tooltip. Each action has one icon in the menus and the toolbars, and the star is only for favorites. Fields and search boxes show one focus outline, **Maximize** and **Close** fill the title bar of the editors, the saved password count no longer covers the key, and the start page cards have no gap under their titles.

- **Data Viewers show every row they receive:** A batch with thousands of narrow rows is no longer dropped. If rows still cannot be shown, also in a run that fails or is stopped, the note under the grid says how many are missing, there and in exports. A capped viewer says how many of the rows it shows, such as "the first 50,000 of 60,000 rows". Column headers show the pipeline's own types, such as `i4` and `wstr(50)`, columns start wide enough for their type even when the first rows are short, and decimal columns sort as numbers, and are numbers in a JSON export, with either runner.
- **Choose the export format as you export:** The notice before a Data Viewer export offers **CSV**, **TSV** and **JSON**, so the choice is there in a narrow window too, in one row with **Choose File & Export** and **Cancel**.
- **Portability matches your target:** The portability badge, the drawer's rating, its counts and its list all describe the execution target you chose, **Hybrid Split** included, so they no longer contradict each other.
- **A steadier Run Bar:** A paused run shows a single **Paused** button in the status position, whose popup names the process the package really runs in. **Stop** sits right after **Run Selected**, and starting a run or turning on **Pause at Start** no longer moves or hides buttons. The number of errors or warnings sits on the corner of the **Problems** and **Output** icons, with all the counts in its tooltip. The **Timeline** tab has a dot on its icon while a run adds to it, and the number of spans in its tooltip, so the row of tabs stays still during a run. When space is short, buttons lose their labels before they move to **More actions**, also **Run Selected**, which has an icon of its own. **Heat Map** is no longer amber while it is on, and names a run only when you imported it.
- **Numbers you can trust after Stop:** A stopped run keeps its real run counts and durations in the **Timeline** and **Heat Map**, also after thousands of loop iterations. If the totals could not be collected, the note calls the numbers partial instead of exact. The **Critical Path** covers the whole run, not only its first tasks.
- **The diagram stays visible during a run:** When the output or a Data Viewer opens, the diagram moves just enough to keep your selection and the tasks you were looking at in view, clear of the selection bar, the zoom buttons and the minimap, so tasks that take turns in a loop all stay visible. In a running **Data Flow** with nothing selected it keeps the components in view. The minimap hides when the canvas is short. A row count or **Data Viewer** label too wide for the space between two components sits above or below them instead of covering them. If they or the tasks no longer fit beside an open panel, the diagram zooms out, and you get your view back when the panel closes or the window grows, also after a run stopped before its first task. **Zoom to Fit** keeps clear of the zoom buttons too. A fitted diagram stays fitted through a run, and one too tall for the low canvas still shows the task you follow.
- **Run states you can see and tell apart:** A running package shows a spinner on its tab, and the **SSIS Studio** button in the title bar shows one while any package runs. A stopped run is **Canceled** in the Run Bar, the diagram, the output and the Data Viewers. In the **Timeline** and the **Heat Map**, red now means failure: a slow task is amber, and the critical path has a neutral outline and a **Crit** tag. The state and duration badges on a task no longer touch.
- **Run panels that fit:** The bars above the output, **Problems**, **Timeline** and **Data Viewers** are one row of one height, and a run neither moves nor hides the buttons of the **Timeline**. In a narrow panel its figures are icons with values, and the tooltip of the total lists them all. In a narrow window the **Data Viewers** bar drops its title first, then their buttons move to **More actions** and their filters become a list instead of running out of sight, and the button that hides the panel stays in reach. Empty tabs show one centered message in plain words, and the two connection types for a new remote execution host wrap instead of scrolling sideways.
- **A complete log from .NET runs:** The execution output has a group for each task and container with its start and outcome, and a row count for every data flow path. In a very long run, errors, warnings and the first and latest message of each task and container stay longest, and the log says how many older messages were left out. Groups keep the order they started in, also when you stop the run. A group opens when its task first runs and stays open until the run ends, so the output of a loop no longer flickers. The output keeps following new messages until you scroll up, and again once you scroll to the end. The command line runner `varia-ssis-run` prints the same start, finish and row count messages, so its output has more lines than before.
- **Readable timelines of very short runs:** The time axis has fractions of a millisecond instead of repeating 0ms and 1ms, and tasks that start together are listed in the order they ran, also in a loop. The Run Bar shows the time of a finished run as the **Timeline** and the output do, such as 95ms or 21.0s. While a run is paused, the total in the **Timeline** counts on as the Run Bar does.

#### Google BigQuery

- **Job History keeps its place:** Questions about canceling or re-running a job, what came of them, failed refreshes, and the custom range's From and To show over the page or in notifications, so the job list no longer jumps while you use it. It says it is reading jobs, or paused with **Resume** beside it, instead of "no jobs" before your scope, range and filters have been read. A quick right-click on a job offers its actions at once and grays out those that do not apply as soon as the job is read, questions about your own jobs say when they started, and in a narrow tab the buttons at the top show only their icons.
- **Tidier job details:** Job History, its details and a finished query's job card write dates and durations the same way, a value a job does not have is an empty cell instead of NULL, an error is the size of the text around it, and a one-line query no longer gets a scrollbar. Under a query's messages, the job's card fits a short pane and Job details opens below its header instead of behind it. Lines in Messages wrap between words, so a price is never split, and Today's BigQuery Spend keeps its total on one line.
- **Steadier Cross-Engine tabs:** The read-only guard and file warnings show under the editor, so your text is no longer pushed down, and the line you are typing stays in view above them. The servers above each editor stay on one row, with the ones that do not fit behind a **+N** button, so both editors start on the same line. The cost prompt totals every BigQuery project of the run, not only those over their threshold, and **Switch to Split view** now has a border.
- **Run dialog that fits a small window:** The dialog for running a query on several servers or projects scrolls its choices and keeps its buttons, the total BigQuery cost and a warning about projects over their limit on screen. While such a query runs, the status bar no longer says Ready.
- **Estimates that stay put:** Session and Read-Only no longer move as a BigQuery estimate changes, and the last figure stays, dimmed, while a new one is on its way. The estimate also stays in place while you type a parameter's value. The Cost Hygiene badge and its list are amber only when a partition filter is missing, and table and column names are drawn as code.
- **Clearer windowed results:** Rows still being read show placeholder bars instead of empty cells, and amber is kept for results with rows missing: the notes that a result is windowed or loading are in the normal text color. **Stop** during Load into memory leaves a note in Messages and keeps your results on screen. Preview Rows says it shows the first 1,000 rows of the table instead of warning about a query option. A column with a long STRUCT or ARRAY type keeps its name in Column Profile; point at the type to read all of it.
- **Plain words about cost:** Saving results to a BigQuery table, loading a sample and profiling a windowed result say in short, whole sentences what they do and what is free. When the table you save to already exists, the message names the choices as the dialog does.
- **Readable query plans:** A BigQuery plan opened from Job History fills its tab. The Slot Timeline's header shows which line is which, in colors the phases do not use for the pending and completed lines, its axis labels are no longer cut, and its hover text is the same small size as in other charts. A spill warning gives its size in MiB or GiB.
- **Easier connections and parameters:** In the BigQuery connection form, a project or an Advanced value that cannot be used says why in red, right under its field. Connecting the untouched first-launch query to BigQuery gives you a GoogleSQL sample instead of a warning about Transact-SQL. Parameters you have not filled in yet are marked **Unset**, only the one that stops a run turns red, and the buttons read **Empty string** and **Empty array**. Disconnecting while a BigQuery job runs says that you choose next whether to cancel it or leave it running.
- **Steady Properties and Time Travel:** In a BigQuery object's Properties, the tabs and the figures' row are in place from the start, also for views, materialized views and external tables, so nothing moves as the properties arrive. Labels is now the last tab. In the Time Travel dialog the time you type stays in place when it is wrong or corrected, and choosing another action no longer moves the dialog.

#### Options, palette and help

- **Options pages open at their top:** Selecting another page, or typing a search, always starts at the title instead of where the last page was scrolled.
- **Wrong numbers show at once:** A number or text that cannot be saved is marked as soon as you leave its field, with a short reason beside it and without moving the rows. The panel at the bottom says which numbers are allowed, such as **Allowed: 1 to 90 days**.
- **A steady Shortcuts page:** Selecting a locked command or recording a key no longer resizes the table or hides the row you clicked, and the table's header keeps its line while you scroll. The result of **Export…** appears at the bottom of Options, a failed export says why in a message of its own, and shortcuts that no longer apply or could not be read are behind a small warning beside the heading.
- **The keyboard keeps its place in Options:** The color theme, tab style and run mode cards are one stop for Tab, and the arrow keys move between them. A tab style is chosen with Enter or Space, so looking along the cards keeps your own opacities. After **Apply**, **Assign**, **Revert**, **Reset**, **Use preset** and similar buttons, or after Escape in a question on the Shortcuts page, the keyboard stays beside what you used instead of jumping to the top of the window.
- **Clearer SQL formatting profiles:** Profiles you make by editing a built-in one, duplicating, importing, creating or renaming always get names of their own, such as **Varia Calm Pro (Custom 2)**, and a profile no default uses says **Not in use**. The button at the bottom of that page is now **Reset Engine Settings**, because it does not touch the rules.
- **Roomier SQL formatting page:** The rules and their preview grow with the window. The switches for whole rule classes are with the profile they belong to, apart from the filters, and the panel at the bottom describes the rule you point at. A number a rule cannot take, such as 9999 for **Max line width**, now says what it was changed to, and an emptied field says which number it keeps. The **Report** button counts only the issues to look at, such as **Report · 2 issues**, and **Detect Style** and the report use the rule names shown on the page.
- **A clearer Editor Tab and Status Bar page:** Every sample tab is visible, each tab style has one name, and the split editor sample stays in view while you change the settings below it.
- **Options pages look alike:** **Commands**, **Scripting** and **Editor Tab and Status Bar** use the same switches and columns as the other pages, and the index limits show their unit, MiB. Enter saves and closes on them too. Controls no longer shift sideways between short and long pages, and a page title with a highlighted search word is no longer split apart. The theme list starts in line with the controls below it. When every setting on a page waits for the next execution, a badge beside the title says so once, and on **Monaco Advanced** the match mode reads **Ignore case**, **Match case** or **Like Find** and the current line highlight **Line**, **Gutter**, **Both** or **None**, so no choice is cut off in a small window.
- **Shorter names on Safety & Guardrails:** The long list of statement kinds is now called **Recommended**, or **Recommended for Production** in the other environments' lists, and the description spells it out. **Confirm risky statements before executing** and **Require typing the name to drop a database or truncate on Production** are the same settings under shorter names.
- **Shorter Query Hints pages:** On **Inline** and **Statements**, choose a hint under **Hint to show** to see only its settings. Rows no longer repeat the name of the hint they stand under.
- **Clearer marks in Options:** Every dot that marks a change has the accent color, also in the Shortcuts tables and beside the pending changes. **Changes applied** goes away when you open another page or search. Rows in the **Mouse** view line up on their first line, and the line numbers in the font preview no longer run into the SQL at large sizes.
- **Remote Execution Host fits its page:** The descriptions wrap inside their cards, the page no longer scrolls sideways, and the program's path has a row of its own.

- **The command palette stays put:** Choosing a command that is not available now highlights that command and explains why below the list, starting with the command's name. The rows no longer move down under the pointer, so a second click cannot reach a different command.
- **Commands you can run come first:** The palette opens with your recent commands and then the ones available now. Those that are not available follow at the end. **BigQuery: Reset Today's Spend** is among them until some spend has been counted today.
- **The keyboard is ready in the tab you open:** Job Activity Monitor and its Fleet version, Agent Overview, Manage Schedules, the Log File Viewer, job comparisons, alerts, operators, proxies, credentials, Query Store and View Recent Deadlocks take the keyboard as they open. In a new alert, operator, proxy or credential you can type its name at once. In the alerts matrix and in a list of jobs, log entries, queries or deadlocks, the arrow keys work without a click first. **View History** on one job in Object Explorer goes to its runs as soon as they are listed. This holds wherever you open them from, such as a job found with Ctrl+Q, Agent Overview's buttons or the status bar. If a list cannot be read, the keyboard stays in the tab, and Varia never comes in front of another application you have switched to meanwhile.
- **One answer when nothing is connected:** Without a SQL Server connection, **Query Store** and **View Recent Deadlocks** are dimmed and say what they need, like Search Objects and Job Activity Monitor, instead of showing a message or an error afterwards.
- **Getting Started reads like a page:** Guide titles, section titles and text now go down in size in that order. A setting or gesture named in a sentence is a link to its Options page instead of a button that breaks the line, and a command without a shortcut no longer says so each time. The header is one row of the same height in the list of guides and in every guide, also in a narrow tab, where the title is smaller so that it is not cut off. The summary scrolls away with the text, so a small window shows more of the guide. Buttons keep their distance from the next sentence, and **Read guide** looks like a link.
- **Samples stay put:** Trying an option in a guide's sample no longer changes the sample's height or moves the text and buttons after it. Only the filter of the SSIS compatibility list still shortens its list.
- **SSIS Studio guide fits its pane:** Names stay inside their boxes in the drawings, steps stack in a narrow window, and the guide no longer scrolls sideways. A status label that has no room beside its title goes to the right end of the next line.
- **Clearer menus:** A check mark in a menu now always means switched on. **Parse** now has a page with a check mark, in the menus and on the Query Bar. **Cut** has scissors, **Commit Open Transaction** has a commit icon and **Add Recommended Alerts…** has a plus sign. The grid menu and **More results tools** use the same names: **Pivot Results…**, **Row Size** and **Cell Preview Panel**, which is no longer easy to confuse with **Preview Cell**.
- **Shorter menu on a column header:** Right-clicking a header in the results no longer lists **Preview Cell**, **Compare Results…**, **Pin as Baseline…**, **Pivot Results…**, the **View** switches other than **Column Profile**, **Export All Results to Excel…** or **Close Results**. They stay in the menu on the cells, and all but **Preview Cell** in **More results tools**.
- **One focus ring in Query History:** The ring goes around the whole entry instead of a part of it.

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

[Unreleased]: https://github.com/CDoughty08/varia-sql-manager/compare/v0.13.1...HEAD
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
