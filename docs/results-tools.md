# Result grid tools

## Output travels with the query

With **Display Execution Time** set to **End**, the query status bar uses the same 24-hour clock as the results header.
While the query runs, it shows elapsed time. When **Read-Only** blocks a statement, the query bar names the SQL
operation, such as **ALTER TABLE DROP COLUMN**, so you can locate it in the script.

Open two queries in separate [editor groups](editor-groups.md) and execute both. Each shows its own rows,
messages and plans. You can keep one grid visible while you read the other query's messages. Moving a query
to another group or window takes its output with it.

In SSIS Studio, focus a grid such as a data viewer to use **Save Results As**, **Show Spaces and Tabs in Results**
or **Show All White Space in Results**. These commands do not fall back to a hidden SQL query.

Each query tab remembers its **Tabs** or **Stacked** layout, **White Space**, **Sort Text By** and **Row Size**
choices. It also remembers whether **Column Profile** and **Cell Preview** are open, their widths, the
profile's **Selected Columns Only** choice and the height of the [Messages strip](#reading-messages). These
choices last across reruns until you close the query tab or Varia. Set defaults for the grid's choices in
**Options › Query Results › SQL Server › Results to Grid**. Changing a default also updates open tabs where
you haven't changed that option. Moving a panel to the left or right applies to all queries.

After upgrading, the workbench removes the old output panels from SQL layouts. If the upgrade notice appears,
open **Details** to check affected layouts and **Results guide** for the new controls. To put output on a
second monitor, move the query there.

- **Ctrl+R** (**⌘R** on macOS) shows or hides output for the current query. **F5** runs the query again while the focus is anywhere in its output, such as after a click on its text or a blank part.
  An F5 shortcut of your own goes first there. **Options › Environment › Shortcuts** lists this one with the scope **Query Output**; removing it keeps F5 in the editor.
  **F6** moves focus between that query's editor and output. **Hide Output** returns the space to the editor and keeps the data.
  An ordinary run opens output when it starts. If you hide output during the run, it opens again on completion
  without changing your active tab or window.
- **Output Hidden** on the Query Bar brings back the selected view. A dot marks new content. Errors in
  Messages or a failed plan estimate change the button's appearance. In a narrow group, look for its icon.
- After a single SELECT, choose **View Retained Results** beside the SQL to reopen the matching grid without
  executing the query again. This [query hint](language-services.md#revisit-a-completed-statement) works in
  Tabs and Stacked layouts while Varia still holds the result and the SQL and connection match the run.
- Choose **Window › Toggle Output Position** to switch between Right and Below, then drag the divider
  to set the split. Narrow groups temporarily use Below. Each position remembers its own size. Cross-Engine
  always shares one output below both editors.
- Choose **Results** for the grid or **Messages** for the complete log. Additional tabs appear when the
  query has an [execution plan or client statistics](execution-plans.md). A saved plan or a value document
  uses its own editor space.

## Named results

A marker comment just before a statement names its result set: `/* #Name="Sample Query" */` or
`-- #Name="Open orders"` (`#Name` in any case, name in double quotes, inner quotes doubled, at most 128 characters).
BigQuery (GoogleSQL) queries and scripts also accept `# #Name="Open orders"` and `#Name="Open orders"` comments.
Unnamed results keep their numbers, so naming one never renumbers another. Markers stacked before one SQL Server `EXEC`
name its result sets in order, when no later statement in the batch can return a set; before a single BigQuery query,
the last marker wins and earlier ones are noted in Messages. To the server a marker is an ordinary comment.

A name is applied only when the batch's text shows which result set the statement returns. Messages says why one was
not (put `GO` between statements to name both) when the marker is inside `BEGIN … END`, a branch or a loop; after an
`EXEC`, `IF`, `WHILE` or an error in the batch; or in a batch that sets `NOEXEC`, `PARSEONLY` or `FMTONLY` anywhere or
whose text mentions SQL Server's XML plan column's name. A trigger returning rows (table, database or server DDL) can
still shift a name when its result has the named statement's column count. With `SET STATISTICS XML ON`, a plan arriving
where a `SELECT *` stood stops naming for the rest of the batch.

## Grid menu

Right-click a header or cell, or press Shift+F10 in the grid. The grid menu and **More Results Tools** keep the
query and result you chose when you opened the menu. If you rerun the query or replace the result, reopen the menu
on the new result. A header's menu is shorter than a cell's: it leaves out **Preview Cell** and **Update Pivot**, and **Compare Results…**, **Pin as
Baseline…**, **Pivot Results…**, the **View** switches other than **Column Profile**, **Export All Results to Excel…** and
**Close Results**, which **More Results Tools** also has. Reopen the grid menu after a sort or filter changes which rows it shows, too. Assign shortcuts
to column commands in Tools > Options > Environment > Shortcuts.

- **Copy** (`Ctrl+C` / `⌘C`) copies a single selected cell **raw** by default (retaining line breaks, tabs and leading/trailing spaces verbatim, replacing only NUL bytes with a space so the clipboard never truncates). Multi-cell selections follow **Line Breaks and Tabs When Copying Multiple Cells** (`queryResults.grid.copyMultiline` under Options › Query Results › SQL Server › Results to Grid: Replace with spaces, Quote for spreadsheets, or Retain verbatim (Raw)). **Copy with Headers** (`Ctrl+Shift+C` / `⇧⌘C`), and **Copy** when **Include column headers when copying results** is on, always flattens cells to tab-separated text so header-aligned pastes stay on one line per row. Overlapping non-aligned Ctrl-selected blocks are refused with a clear message (matching Excel) so cells are never silently duplicated; blocks sharing exact rows or exact columns still merge cleanly.
- **Copy Raw** (under **Copy Special**) copies the current selection (one cell or many) without flattening line breaks or tabs inside cells.
- **Copy Special** also offers **Copy as Quoted TSV (Excel)** (RFC-style double-quoted tab-separated fields so spreadsheets keep multiline cells inside one cell), **Copy as CSV** (RFC 4180), **Copy as JSON** (JSON array of row objects, one object per line), **Copy as SQL IN** / **Copy as SQL IN (Distinct)** (single-column selections formatted as dialect-aware `IN (...)` predicates, omitting `NULL`s cleanly), **Copy as INSERT INTO** (dialect-aware multi-row `INSERT INTO ... VALUES` statements using `#Name` or a clean fallback table name, chunked at 1,000 rows per statement for SQL Server), and **Copy as Markdown Table** (pipe/HTML-escaped GFM tables with numeric columns right-aligned).
  In SQL Server, SQL IN and INSERT INTO separate the date and time in `datetime` and `smalldatetime` with a
  `T` so the session language cannot swap the day and month. INSERT INTO warns when a selection includes
  `sql_variant`. Its non-NULL values become Unicode text. Cast them to the intended types before inserting.
  In BigQuery, both commands include the NUMERIC or BIGNUMERIC type for whole numbers outside the INT64 range.
  **Copy as INSERT INTO** uses typed JSON, interval, geography and range expressions and builds typed arrays
  and structs from the grid's JSON values. It omits nested length, precision and scale from those constructors.
  Struct fields need simple names made of letters,
  digits and underscores. For these types, if the value or type is cut short, or the type cannot be reconstructed (for example,
  a struct containing JSON where a JSON null and a SQL NULL look alike), Varia stops and names the column.
  Select other columns or convert that value to a scalar in the query before copying it.
- **Copy Column Name**: the raw name only (an unnamed column copies an empty string).
- **Preview Cell**: opens the **Cell preview** side panel on the clicked or active cell.
- **Fit Column**: fits the column to its header and widest measured value, as double-clicking its right border does
  (first 4,096 rows plus visible rows, within width limits). From the keyboard menu, the active column.
  The initial width of a result column is capped at 400 px. An ellipsis marks text that does not fit.
  Widen the column or open **Preview Cell** to see more. Copy reads the stored value. If a storage limit
  truncated that value, its ellipsis stays visible even after you widen the column.
- **Columns** (grid menu › **Columns**, results toolbar **Choose Columns** button, **More Results Tools**, or Command Palette):
  the grid context menu offers **Pin / Unpin Column**, **Pin Columns Up to Here**, **Hide Column**, **Unpin All Columns**,
  **Show All Columns**, and **Choose Columns…** on the clicked or active column; the Command Palette offers
  **Choose Columns…**, **Unpin All Columns**, and **Show All Columns**.
- **View** (grid menu) holds the switches for what the grids show: **Show Spaces and Tabs**, **Show All White Space**,
  **Cell Preview Panel**, **Column Profile** and **Row Size**. Those last three, **Pivot Results**, **Compare Results**,
  **Choose Columns** and **Results as Tabs** have one name wherever they appear: the toolbar, the menus and the palette.
- **Close Results** (grid menu, results toolbar, palette): releases all the query's result sets, keeps Messages. Once a
  BigQuery job starts you can use the palette even before rows arrive. Choose whether to cancel the job or leave it running, unless a choice was remembered
  ([BigQuery](bigquery.md#re-attaching-to-jobs)); otherwise it is unavailable while executing.
  Hiding the results pane keeps results. The toolbar never switches or closes documents.

## Column pinning, visibility and jump picker

- **Freeze columns on the left:** Pin up to **8 columns** (and at most **60% of the grid viewport width**, whichever limit
  is reached first) from the grid context menu (**Columns › Pin / Unpin Column** or **Pin Columns Up to Here**) or the
  **Choose Columns** popover (and clear all pins or hidden columns from the Command Palette via **Unpin All Columns** and
  **Show All Columns**). Pinned columns stay fixed at the left edge beside the row-number
  gutter while scrolling horizontally, scroll vertically in lockstep with the rest of the grid, and support seamless
  keyboard navigation (`ArrowLeft`/`ArrowRight`, `Home`/`End`, `Shift+Arrow`, `Ctrl+A`), drag selection, sorting,
  filtering, and column resizing across the pinned divider.
- **Choosing columns and jump-to-column:** Click the **Choose Columns** button in the results toolbar (or run **Choose Columns…**)
  to open a searchable floating picker listing every column with its SQL data type. Filter live by column name or SQL type,
  tick or untick visibility checkboxes (at least one column always remains visible), pin or unpin columns, move columns up
  or down within their group, click a column name (or press Enter in the search box) to scroll straight to it (unhiding it
  automatically if hidden), or use **Show All**, **Unpin All**, and **Reset Order**. When any column is pinned, hidden, or
  reordered, the toolbar button highlights as a compact chip (for example `12/48` or `2 pinned`).
- **Scope & copy behavior:** Pinned, hidden, and reordered column state is kept per result set while you switch between
  Result tabs and resets cleanly when a new query runs. **Copy** (`Ctrl+C`, Copy with Headers, Copy Special) and the
  selection summary bar exclude user-hidden columns (copying the selected visible columns in result-set column order);
  **Save Results As** exports the full result set's columns. Column layout controls are unavailable on bare preview grids
  and while a grid is transposed.

## Sorting, filtering and highlighting

- Grids with sorting or filtering start each column at least 64 px wide so its header has room for the buttons.
  To select the column, click its header to the left of the buttons. If you drag or fit it below 64 px, the
  header shows only active sort and filter indicators. Right-click the header to sort or filter at that width.
- A column header's sort button sorts ascending, then descending, then back to the original order. Shift+click adds
  further columns. The grid menu has Sort Ascending, Sort Descending, **Then Sort** (Ascending or Descending, as a further column) and Clear Sort.
- **Sort Text By** orders text by value (the column's collation, NULL first ascending), character count or byte count.
  Byte count also applies to binary columns. Changing this choice re-sorts affected in-memory grids in the current
  query tab. It leaves windowed BigQuery results alone. Sorting those grids directly runs a billed query after an estimate.
- SQL Server `_BIN2` sorts Unicode text by UTF-16 units. For example, an emoji can precede a full-width A.
  For `varchar`, `char` and `text`, both `_BIN2` and `_BIN` sort the bytes in the column’s code page.
  The shorter value compares as if padded with spaces, so `a` followed by a tab sorts before `a`.
  Filtering for `ab` excludes rows with a soft hyphen or a zero-width space between the letters.
- With `SQL_Latin1_General_CP1_CI_AS`, sorting, filtering by selected values, Compare and Column Profile
  use SQL Server's dictionary order for `varchar`, `char` and `text`. For example, `m²` differs from `m2`
  in `varchar` even though SQL Server treats them as equal in `nvarchar`.
- Other ordinary text comparisons use Windows NLS on Windows and ICU on other platforms. These local
  rules can differ from the server's collation version or SQL sort order. Use SQL Server's `ORDER BY`
  or `WHERE` in the query when you need the server's result.
- **White Space** marks spaces and tabs or all white space, including line breaks, without changing copied or saved
  values. The results toolbar changes the marks only in that query tab. Other grids, including live grids, share
  the setting in Options.
- float and real values show SSMS's 15 and 7 significant digits, but sorts, filters, the funnel's distinct values,
  duplicates, the column profile, Pivot and comparisons use the exact value: 1E0 and 1.0000000000000002E0 both show as
  1 yet sort apart, filter apart and compare as changed. In the funnel's list, and its search, a value the grid rounds
  shows its exact digits (1.0000000000000002, or 0.30000000000000004 for 0.1E0 + 0.2E0).
- With filters, the result's caption counts the rows kept ("34 of 100 rows") and lists each filter with a Remove button;
  a column's funnel stays filled while that column has a filter. An empty result says "No rows". If no rows match the
  filters, **Clear Filters** in the grid restores the rows and keeps the sort. Keeping a sort on a windowed BigQuery
  result runs a billed query after an estimate.
- **Highlight** (grid menu) colors rows yellow, green, blue, purple or red, while the tab is open; the menu shows a chip of each color (macOS native menus show the names only); Ctrl+Shift+H applies the last color picked. A highlight follows its row by a
  unique key column (else the whole row) through sorting and re-runs; when a re-run loses the key column, the grid says so and **Clear All
  Highlights** starts again.
- **Filter** (grid menu) keeps the selected cells' values, other values, the range from the lowest to the highest
  selected value, no NULLs in a column, or the rows that repeat in the selected columns or in every column. Values match
  by the column's collation. A selection across columns, contiguous or Ctrl+clicked, adds one filter a column from the
  cells selected in it, and a row must pass them all (**Filter for Selected Values** on two columns keeps the rows whose
  values match in both). Filters stack with each other and with a sort; Search, the column profile, highlights, Copy
  and Save Results As follow the filtered rows.
- A column header's funnel (**Filter Column Values…**, Alt+Down in a grid) lists every distinct value with its count,
  most frequent first or by value, as a checklist with a search and NULL as an entry; OK keeps the ticked values. It also
  filters by a condition such as Equals, Does not equal, Between, Is NULL or Is not NULL. For **Between**, choose the
  lowest and highest values side by side. Both are included.
- Beside the values, an **action list** changes with what you are doing, and each action shows how many values it
  touches: **Tick All**, **Untick All** and **Invert Ticks**; with a search, **Tick the Matches**, **Tick Only the
  Matches** (unticking every other value) and **Untick the Matches**, with Tick All and Untick All apart; with two or more
  values selected, **Tick the Selected**, **Untick the Selected** and **Tick Only the Selected**. An action that would
  touch no value is off. The line under the lists counts the values and the ticked ones.
- Selecting a value is not ticking it: the highlight marks the values you are about to act on, the check box what the
  filter keeps. A click ticks a value and selects it alone; Ctrl+click (⌘-click on macOS) adds a value to the selection
  or takes it out, Shift+click selects from the last value clicked, and Ctrl+Shift+click adds that range. Space ticks the
  selection: if any selected value is unticked it ticks them all, otherwise it unticks them all.
- The funnel works from the keyboard alone:

  | Keys | In the values list |
  | --- | --- |
  | ↑ ↓, Page Up, Page Down, Home, End | Move, selecting the value |
  | Shift with any of those, Ctrl+Shift+Home or End | Select from the anchor |
  | Ctrl+↑, Ctrl+↓ | Move without changing the selection |
  | Ctrl+Space | Add the value to the selection, or take it out |
  | Ctrl+A | Select every value listed (the matches, with a search) |
  | Space | Tick or untick the selection |
  | ← | Go to the action list (→ comes back; Enter or Space runs an action) |
  | ↑ on the first value, or the first action | Go back to the search |
  | A letter or digit | Type it in the search |
  | Enter | OK (Ctrl+Enter is OK anywhere in the funnel) |
  | Esc | Cancel |

  Down in the search goes to the values. The values list is one Tab stop, between the search and the condition.
- The funnel opens beside its column, on the right when it fits and otherwise on the left (above or below a
  transposed grid's row), narrower than its kept width when neither side has room for that, so it covers the values it
  filters only when a column leaves too little room on both sides. Drag its corner grip to resize it; it stays on the
  side it was on while you drag. The size is kept
  for every grid as **Column Filter Width** and **Column Filter Height** in Options › Query Results › SQL Server ›
  Results to Grid.
- A sort or filter that fails leaves the grid as it was and shows the whole reason in a notification, which stays until
  you dismiss it or the same action fails again on that result. A funnel's values that cannot be listed say why in the funnel.
- **Clear Filters** (grid menu › Filter, Ctrl+Shift+L in a grid, ⇧⌘L on macOS) takes every filter off the grid; the
  result's caption takes them off one at a time.
- **Search** (results toolbar, Ctrl+F in a grid) finds matching cells in every grid of the run, in memory, comparing text
  by its column's collation; Enter and Shift+Enter (F3 and Shift+F3 in a grid, ⌘G and ⇧⌘G on macOS) step through them in each grid's order.
  A new search starts in the result you are looking at, from its active cell on, then from its top. It moves to another
  result only when that one has no match. Of stacked results, that is the one you used last while at least half of it
  shows, else the first that shows whole. In **Columns** and **Both**, it starts at the first matching
  header at or after the active cell's column.
  Its scope toggle switches between **Cells** (default, cell values only), **Columns** (column names only, fading non-matching columns),
  and **Both** (column names and cell values together, stepping through each grid's matching headers then cells and fading columns that have neither a matching name nor a cell match; hover the match count for the column/cell breakdown). A clear **×** button beside the input clears the query and returns focus to the box (as Escape does). Totals of 10,000 or more are shortened ("1 of 103K", the whole number in the tooltip), a text of up to eight letters shows whole before its count, and while a new text is searched the last count stays, dimmed.
- When several grids are loading, they take turns reading rows. Visible rows take priority over reading
  ahead, so you can start reviewing one grid while the others are still loading. If the visible grids
  repeatedly fill the shared cache before all their rows appear, the affected grid pauses those reads.
  Make the grid smaller or hide another grid, then choose **Retry**.
- When you switch from Results to Messages in the same group, hide Results or minimize its window,
  the grid pauses drawing, row sizing, selection summaries, column profiling and cell previews. Queries,
  searches, copies and saves continue. When you return, the grid shows the latest rows and your selection.
  A query window with Results open can stay visible while the main window is minimized.
- **Narrow grids.** When the open panels would leave less than 160 px for the grid even at their minimum
  widths, Column Profile, Cell Preview and Pivot fold into buttons on the right. With Results visible, use the
  toolbar, menu or command palette to open a panel over that query’s grid. The toolbar's button is pressed only while that
  panel is open there, and clicking it again closes the panel. **Column Profile** and **Cell Preview Panel** work the same way
  in the menu, where they are checked, and in the palette; **Pivot Results…** there always opens the builder. A click on the
  grid closes Cell Preview, so the grid's own menu opens it again. Use the buttons to switch panels.
  Column Profile stays open when you select another column in the grid. Press **Escape** in the panel to
  return to its button. Closing a panel that has the focus gives the focus to the grid, or to the next panel's button while
  others stay folded. Widening the group brings the panels back beside the grid at their previous widths.
- **Room beside the grid.** When Column Profile, Cell Preview or Pivot opens and takes part of the grid's width, a selected
  cell that was in view stays in view. In a narrow panel, its title gives way so you can read which result or cell it shows.
- **Panel widths.** Drag the edge of Column Profile or Cell Preview facing the grid to resize that panel in the
  current query tab. Double-click the edge to use the width in Options again and follow future changes to it.
- **Column Profile** (results toolbar, or **View** on the grid menu) opens a panel with each column's NULLs, distinct
  values (exact up to 16,384, then estimated; equal under the column's collation), lowest and highest values, lengths in
  characters and bytes, and a histogram, computed in the backend over the rows the grid shows. A re-sort of a loaded
  result keeps it; it is computed again when the filters change, the result finishes loading or the query runs again.
  A comparison's panel is titled Column profile with the comparison's name under it ("Differences: Result 1 →
  Result 3"), and a Pivot's names the Pivot, never the number Varia gave it. A comparison's cards show each column's
  changes instead of its values: a bar and "N changed · N differ only by collation · N added · N removed · N same", with
  ⚷ on key columns; **Show Value Statistics** shows the usual figures and histogram, of the new side's values (the old
  side's for removed rows), as its caption says. Each comparison remembers this choice while you view other
  results. Rebuilding the comparison starts with change counts again.
  The panel follows the grid's selection: the cards of the selected columns are tinted, the active cell's column's card
  is shaded and scrolled into view (also as the panel opens and its figures arrive, until you scroll the list), and a click, Enter or Space on a card selects its column in the grid. The cards are
  one Tab stop (the active column's card), with the arrows, Home and End between them. **Selected Columns Only** (the
  panel's filter button, or Column Profile: Selected Columns Only in the ⋯ menu or the palette;
  `queryResults.grid.columnProfileSelectedOnly`) lists only the selected columns' cards. Holding Ctrl (⌘ on macOS) with
  the pointer on the panel peeks at the other list while it is held: only the selected columns, or every column when
  Selected Columns Only is on; the line over the cards says so, and Ctrl with another key (Ctrl+C) is not a peek. The modifier can be
  changed to Shift in Shortcut Mapping ([gestures](gestures.md), Peek at Selected Columns). Cards move, appear and fade
  with transform and opacity only, and not at all under reduced motion.
  The panel docks on the right of the grids, or on the left (`queryResults.grid.columnProfilePosition`): the **Move to
  Left** / **Move to Right** button in its head, its right-click menu (Move to Left or Right, Selected Columns Only, Close
  Column Profile), or Column Profile: Dock on Left in the ⋯ menu or the palette. Docked left, it
  comes before the grids in Tab order too. Pivot stays on the right. Column Profile keeps the same width on either
  side (`queryResults.grid.columnProfileWidth`, 200 to 800 px). With the divider focused, the arrow keys adjust
  the width in steps of 16 px (48 with Shift).
- **Cell preview** (results toolbar's **Cell Preview Panel** button, **Preview Cell** or **View › Cell Preview Panel** on the grid menu, clicking a
  JSON, XML, or BigQuery ARRAY/STRUCT link cell, or double-clicking any data cell) opens a side panel in that query tab with a read-only
  Monaco editor for inspecting full cell contents without leaving the grid. Execution-plan links still open directly in a
  plan tab, and the header's **Open Value in New Tab** button promotes JSON, XML or plan values to a full tab on demand.
  Once open, Cell preview follows the active cell as you move through the grid unless **Pin** is active. Its bar shows the
  column's SQL type, line count and UTF-8 byte size (a binary value's stored bytes instead, "3 B" for `0x02FF00`; "first
  64 KB" when Varia keeps only the start), stored line-ending kind (`CRLF`, `LF`, `CR`, or `Mixed`), **Pretty / Raw**
  formatting for valid JSON and XML (offloaded to a worker for large payloads; truncated cells stay unformatted, and the tooltip of **Pretty** says why while it is off), a syntax **Language** override (`Auto`, `JSON`, `XML`, `SQL`, `Plain Text`), **Word Wrap** (unavailable for values over 65,536 characters without an early line break, with the reason in its tooltip, which suggests **Pretty** where that breaks the value into lines), **Show White
  Space**, **Find** (`Ctrl+F` inside the editor; its box moves the text down and never covers the match it is on, and counts the matches
  unless the panel is narrower than its default width), and **Copy Raw**. In a narrow panel, the copy icon alone stands for **Copy Raw**.
  Like Column Profile, it docks on the right or left
  (`queryResults.grid.cellPreviewPosition`) and keeps the same width on either side (`queryResults.grid.cellPreviewWidth`,
  220 to 900 px). When Column Profile and Cell Preview fit on the same side, they sit
  side by side with **Column Profile closest to the grid**.
  Switch queries and return to the same cell. Each result remembers Pretty or Raw, Word Wrap and Show White
  Space. A language override follows the current cell. **Pin** keeps a value through sorts, filters and switching
  queries. A **Truncated** or **Pinned** chip in the bar, only its icon in a narrow panel, says so without moving the value:
  click it for the limit, or for the pinned cell and **Follow selection**, which returns to the cell selected in the grid. Closing Cell Preview clears only that
  query tab's pins. Running the query again, replacing a result or losing its connection to the backend clears its pin.

  Pins share space for 16,777,216 UTF-16 units of raw and formatted text across all windows. If a new pin
  needs space, Varia releases the least recently viewed hidden pins first and tells you when you return.
  Visible pins stay in place. If releasing all hidden pins would still leave too little room, Varia keeps every
  existing pin. Unpin a value in another query and try again.

  Hiding the preview releases its editor and unpinned text. When you return, the preview reads the
  current cell or shows its pin. **Copy Raw** preserves the stored line breaks. Selecting and copying
  text in the editor uses the displayed line breaks, with Windows clipboard conventions on Windows.
- **Row Size** draws a bar behind each row number for the row's size (the sum of DATALENGTH over its columns), flagging
  only genuine large outliers (over half the largest row and either at least 4 KiB or 2.5× the mean) in the warning
  colour so uniform rows stay calm; hover a row number for the exact bytes.

## Keep Selected Rows

**Keep Selected Rows** (grid menu › Filter) keeps exactly the rows the selection covers, whatever their values, on a
Table, a Pivot or a comparison. It is one filter (one of the 16 a grid can stack), shown as "N selected rows"; a grid
has at most one, and keeping a new selection replaces it in place, or last when a duplicates filter follows it, so the
grid shows exactly the rows selected. It takes at most 4,095 rows in 256 separate ranges; a larger selection says so and
changes nothing. Rows that arrive after it was applied to a running query are not kept.

## Closing one result

A caption's **Close** button closes that view and frees its memory: a result's ("Close Result 2", tooltip "Close Result
2 and its Pivot") takes its Pivot too; a Pivot's ("Close Pivot of Result 2") or comparison's closes only that. **Close
Just This Result** (grid menu) and **Close Result** (palette; the grid last used, unavailable until one is used) do the
same. Unavailable while executing; no undo.

- Other results keep names, numbers, sort, filters, selection and heights. Comparisons made from it stay.
- Work being built from it (pivot, comparison, sort, copy) is cancelled; a save already writing finishes.
- The run summary and row count do not change.
- Closing the last result shows "Results were closed. Execute the query again to see them."; Messages, captured plans and
  Close Results (which releases them) stay; Find in Results, Find Next/Previous, Save Results As, Pivot, Compare and
  Transpose become unavailable.
- Focus goes to the next caption, else the previous, else the Results tab (a Pivot's: its result's caption; Close
  Results from the output: the surviving Results tab).

## Long operations

Sorts, filters, column profiles, Pivots and comparisons run in the backend over the whole result. Past 300 ms the results
toolbar shows the operation and result, its phase ("Reading keys", "Sorting", "Finding row keys"), a rising percentage
(none while a phase cannot tell), elapsed time after 10 seconds, and **Cancel**. A sort or filter also shows a ring on
its column's sort button and a bar along the grid's top.

- While a sort or filter runs, that grid's sorting and filtering, Keep Selected Rows, Save Results As and
  Pivot Build/Update are dimmed. **Sort Text By** waits for all sorts and filters in that query tab.
  A click points at the running operation. Copy copies what the grid shows.
- Cancel, or Escape in the grid, keeps the previous order and rows.
- A grid sorted or filtered while rows arrived is rebuilt from every row once they are in; cancelling that keeps the
  partial view, and Save Results As asks to sort or filter again first.
- Screen readers hear start, end and why a click waited.

**Row memory.** When a running query stops keeping rows (result memory budget full, or the computer low on memory), the
grid's strip says so while the query keeps reading and counting, with **Stop query** (Cancel Executing Query, Alt+Pause on
Windows and Linux; Tab reaches it from the grid, Enter or Space presses it; it then reads **Canceling…** until the server has stopped the query). Kept rows stay; when the query ends the
button goes and focus returns to the grid. Messages names the budget's size as the strip does ("<1 MB" for a budget below
one). The **Maximum Rows Kept per Execution** strip has no button; the toolbar's Cancel still stops the query. That limit
counts over every result set of one execution, SQL Server's batches and a BigQuery script's statements alike. Per-cell
storage caps (**Maximum Characters Retrieved (non-XML data)**, **Maximum Characters Retrieved (XML and JSON data)**, and
**Maximum Bytes Retrieved (binary data)** under Options › Query Results › SQL Server › Results to Grid) default to
65,535 characters, 2,097,152 characters, and 32,766 bytes respectively and can be adjusted up to 2,097,152 characters
(non-XML text) or 4,194,304 characters/bytes (XML/JSON and binary), always bounded by the 8 MiB per-row limit and the
result memory limit.

A BigQuery result can instead stay windowed in BigQuery: its rows are read into a bounded cache as the grid scrolls, and
an Automatic result the budget refuses part way switches to windowed rather than stopping. Its sorts, filters and value
lists run in BigQuery as billed queries ([Sort and filter in BigQuery](bigquery.md#sort-and-filter-in-bigquery)). Copy
reads its rows through that cache within the Copy limit, Save Results As streams them from BigQuery to the file, and
Load into memory (its grid's strip, the toolbar's ⋯, offered while the result fits the result memory free) reads the
whole result into memory. Column Profile on a windowed BigQuery result offers opt-in push-down quick profiling (with a free dry-run byte estimate first, capped at 32 columns; [Windowed Push-Down Quick Profiling](bigquery.md#windowed-push-down-quick-profiling)), while in-memory profiling (`results.profile`), pivots and comparisons need rows in memory and refuse a windowed result
(docs/bigquery.md, [Residence](bigquery.md#residence)); Search searches the run's other grids, skips a windowed one and
says so ("A result windowed in BigQuery was not searched").

After a splitter between results is dragged, a later result takes an average share; the others keep their proportions.

## Groups

Each result is a group named by its number or its `#Name`. The stack shows each result's grid (Table) with its **Pivot** under it once
built, then comparisons in the order made ("Differences: Result 1 → Result 3"). A SQL-returned plan set (`SET
SHOWPLAN_XML ON`, say) is a numbered group too: its link opens the plan, closing it removes the plan from the Execution
plan pane, and it has no Pivot, Compare or Transpose. The Results tab's badge and the run summary's row count cover only the query's own results. After
a re-run results return in the same order and names and the last-used result is again current; Pivots and comparisons
are not rebuilt.

### Pivots

- One Pivot per result, always read from the result's own rows. The builder picks row groups, an optional column
  group and values: Count, Distinct Count, Sum, Average, Min or Max (Sum and Average for numeric columns only). Text
  groups by the column's collation, NULL is a group of its own, and decimal sums keep all 38 digits. A pivot of more than
  256 column groups (fewer with many values), 100,000 row groups or 4,000,000 figures is refused with a message saying which.
- BigQuery NUMERIC sums use the column's declared scale, or nine fractional places for an unparameterized column. Averages keep at least six fractional places. BIGNUMERIC sums and averages keep all 38 fractional places. An aggregate outside its output range shows a cell error.
- The builder belongs to the grid you last used (for a comparison or plan set, the first pivotable result) and names it.
  Each result keeps its draft, inherited by a re-run's result of the same number. **Pivot Results…** on a Pivot opens
  the builder with what that Pivot was built with.
- **Build Pivot** on a result with a Pivot replaces it once built; the old stays readable. A build that fails, is
  cancelled or does not fit leaves it and says why (the old is never freed to make room; the builder suggests closing it).
- A rebuilt Pivot keeps its place, name, focus, drawing (transposed, same header column if present), and sort keys and
  widths on columns named once in both. Filters, selection and scroll reset; the toolbar says when filters went.
- Across the workbench and its query windows, up to four Pivot builds and comparisons run at once.
  The builder shows when a build is waiting. If the backend is busy, Varia retries after 1, 4 and 16 seconds.
- A failed build's message shows under **Columns**, scrolled into view, until the draft is edited or built again. The
  fields scroll with it and the builder's explanations; only **Build Pivot** and short waiting notes stay fixed below them.
- The builder closes with the results (Close Results, a run with none, closing the last result) and the next run does not
  reopen it; drafts stay for the next **Pivot Results…**.
- A Pivot's strip says when its result holds only part of the query's rows. It is amber only then, when it is out of date
  or when long values were grouped by the part Varia keeps; otherwise it is plain text.
- Two large Pivot builds of one query can refuse each other with `TOO_LARGE`, and a replacement counts the old Pivot's
  memory against the new one until it is built.

### Out-of-date Pivots

When its result's filters change (added, removed, replaced, Keep Selected Rows), a Pivot is **out of date**: its caption
shows "Out of date" with **Update** (in Tabs, on the row above its grid, plus a dot on its tab) and its strip says so.
Sorting, or re-applying the same values, does not mark it.

**Update** (also **Pivot › Update Pivot** in the menu on a cell, and in the palette) rebuilds from the Pivot's own
build settings (not unbuilt builder edits) over the result as now filtered, replacing it as Build Pivot does; **Cancel**
shows on the caption meanwhile, and a failure leaves the old Pivot and says why in a notification. It waits for the query
and the result's sort or filter, and is not offered once the backend has stopped.

**Automatic rebuild**, when the result stores at most 500,000 rows (stored, not filtered) and the last build took under
250 ms: a filter change rebuilds at once ("Building again…" with Cancel).

- Automatic rebuilds run for each visible Results view with the Pivot selected in Tabs or expanded in Stacked.
  A query in a popout can stay visible while the main window is minimized or showing SSIS Studio.
- Hiding the Pivot, covering its query or minimizing its window stops an automatic rebuild. The Pivot keeps its
  out-of-date mark and catches up with the latest filters when you show it again.
- A newer filter change replaces a running rebuild. A failed or cancelled one leaves the mark, says why, and is not
  retried until the filters change.
- It does not select the Pivot's tab or clear a failed Build Pivot message of yours. Like Update, it resets the Pivot's
  filters, selection and scroll, and the toolbar says so.
- Never stops a rebuild you started; a running Copy of the Pivot holds it back.

## Comparisons

**Compare Results…** (grid menu; palette, not offered while Results is hidden; toolbar **Compare Results**, hidden when
narrow) opens the Compare popover under the toolbar button or at the grid's top right. That grid is new (+),
the picked result old (−); **Swap Old and New** turns them. Names read old → new ("Differences: Result 1 → Result 3"),
with " (exact text)" after them when Exact text is on.

- Offered: complete in-memory Tables sharing 1 to 4,092 columns (never Pivots, comparisons, or plan sets; the backend
  refuses them too), grouped into **This tab** (the current run's other results), **Pinned baselines (N)**, and
  **Open results from other tabs**. Windowed BigQuery results in other tabs appear disabled with **Load result into
  memory first** (and **Expired in BigQuery** / **Not enough free memory** when unavailable). One same-tab candidate with
  no baselines or other-tab targets shows no list; otherwise each candidate shows its rows and an amber "2 of 3 columns"
  chip when a column does not pair.
- **Pinned baselines:** **Pin as Baseline…** (grid menu, results toolbar, Compare popover header, or palette) saves an
  immutable snapshot of a complete in-memory Table with an editable label (1–128 characters) so you can compare against it
  after re-running or from any other query tab. Up to **8 baselines** may be pinned at once, sharing a dedicated
  **25% share of result memory** (`TOO_LARGE` when either limit is exceeded; windowed BigQuery results must be loaded into
  memory first). Baselines survive tab re-execution and tab close, and clear automatically if the SQL backend restarts.
  Both the Compare popover (**Pinned baselines**) and the status bar's **Memory** popover (**Pinned baselines**, listed
  independently of the largest-results list) offer inline **Rename** and **Unpin / Release** (plus **Release All** in
  Memory). Pinning shares immutable page payloads copy-on-write so pinning is fast. A baseline reserves its full size on
  its own against both the 25% baseline limit and overall result memory until unpinned (or the backend restarts); while
  its source result is still open, those rows are counted twice.
  From the palette or a shortcut, Pin as Baseline and Compare Results take the grid you used last, else the first result.
  When one of them, or Compare with Previous Result, can't run, it says why.
  Opening **Compare Results** from the Command Palette while naming a baseline replaces the naming dialog.
  An unfinished name is discarded. A pin you already submitted can still finish in the background.
  If the pin fails after you close or replace the dialog, a notification shows the baseline name and reason.
- First pick: your last choice on that result in this tab (partner and direction), else the nearest earlier result in the
  tab (which **Compare with Previous Result** compares at once), else the first matching pinned baseline or other-tab
  result. Exact text keeps your last explicit choice in the tab; otherwise cross-engine pairs (SQL Server paired with
  BigQuery in the same multi-server run, across tabs, or via a pinned baseline) default **Exact text** on so swapping
  sides stays symmetric. Only choices are remembered; closing the tab forgets them.
- Columns pair by name (case-insensitive), both text or both binary, repeats in order; no manual mapping. Left-out columns
  are listed (with both types when the kind differs) and named on the strip.
- Compare uses the first result's collation for text. Under a case-insensitive collation, it underlines the difference
  between `A` and `a` and counts them as equal. Under a SQL Server `_BIN2` collation, it marks them as changed.
  With other collations, local equality rules (Windows NLS or ICU) can differ from SQL Server's.
  **Exact text** compares every character, including trailing spaces. When long values were compared by the part
  Varia keeps, the strip says so.
- A column whose kind changed compares by the old result's kind. Numbers compare by value (2.0 is 2.00); text that is
  not a number, such as empty text, never equals one; trailing spaces are underlined, as in text.
- Stored results are compared, ignoring the inputs' sorts and filters; the popover warns, and the comparison's notices say
  so when an input had any.

**Compare** (or Enter) starts it; the popover closes when it is ready and the comparison takes focus (unless you closed
the popover or switched pair meanwhile; with the palette over it, it stays and offers Show It). **Cancel** shows while it
runs; failures show in the popover, or in a notification naming both results once it has closed. A run has one comparison of two results each way
round: when it already has the popover's pair, the button reads **Show It** and goes to it, or **Update** when the
popover's Exact text differs, which changes that comparison in place. Asking again while it runs does nothing; asking
with other options gives up the first run and starts again with them. **Compare with Previous Result** gives the
focus to the comparison it makes, unless you used another result meanwhile. It goes to the comparison the run has and
never turns its Exact text off; its Exact Text form turns it on.

The comparison is a diff after the results, laid out by **Options › Query Results › SQL Server › Results to Grid ›
Comparisons › Layout** (`queryResults.compare.layout`). **One row** (the default) shows each entry once: a changed value
as its old value struck through, an arrow and the new value in bold, the rest of a changed row dimmed, and the active cell
named "Price, changed from 5120.00 to 4980.00" for screen readers. Very narrow columns show only the new value
or its ellipsis. Widen the column to see both values. **Two rows** is a unified, git-style diff: each changed
row as its old row (−) and new row (+), the active cell named "Price, old value 5120.00" or "Price, new value 4980.00".
A comparison with more than 2,046 compared columns cannot show one row per entry, so it shows two rows and says so. Both
show added and removed rows; unchanged rows stay unless **Rows** is Changes only ([Rows](#rows-of-a-comparison)). Its columns
are only the compared data: each row's header is a gutter with a bar for its kind, its mark (− or +) and its number in its
own result (the old one's on a − row), and names the kind and the row in both results for screen readers and in its
tooltip ("Changed, old values; row 3 in Result 1, row 4 in Result 2"). A column with changes has its header underlined
with a dot (screen readers hear "Has changes"); a key column starts with ⚷ ("Key column"). The kind and row numbers are not columns, so
they cannot be sorted, filtered, searched or profiled; Copy writes only the data columns, while **Save Results As**
writes `Change`, `Old row` and `New row` before them. A comparison stored one row per entry saves each column followed by `<name> (old)`, filled only where the value changed (an old NULL is written as `NULL` even when NULL text is empty, so in CSV and TSV an old value that is the text NULL reads the same). An added or removed row has a faint wash; on a changed row's old
and new rows only the changed values are coloured, struck through on the old row and bold on the new, and unchanged rows
are not coloured. Highlights, search matches and the selection are drawn over these colours as translucent layers rather
than replacing them, so a changed value stays visible when it is highlighted, matched or selected; in Windows high
contrast, changed values are outlined and keep their strikethrough or bold. A comparison is never transposed. Rows match as the [match menu](#match-rows-by) says, Automatic by default (a key column unique in both, else whole rows), and the strip says which ("rows matched by Id", "whole rows matched"). A key or row that repeats pairs its copies in order; when that happens a row's gutter shows ≈ ("repeated key"). A removed and an added row that look alike (most of their other values equal) are a possible match: the gutter shows ? and names the other row, without changing the counts or colours. A row with more changed values than its gutter can list names "More changes in this row are not listed". **Compare with Previous
Result (Exact Text)** in the palette compares every character. Comparisons share the workbench limit of four jobs with Pivot builds. If the backend is busy, Varia retries after 1, 4 and 16 seconds.
A run keeps at most 1,000 results, comparisons and Pivots (including those building); past that it is refused.

Escape or **Close** returns focus to the control that opened the popover. The toolbar's
**Compare Results** button also closes it. Clicking outside, moving focus with F6 or F8, hiding output, switching tabs in that group or
moving the query between windows dismisses it. While its query waits at its BigQuery cost prompt, clicking outside or
leaving hides it instead, and it comes back after the answer ([Where the prompt shows](bigquery.md#where-the-prompt-shows)). Running the query again or closing the source result also
closes the popover. Closing a picked result clears the selection.

A comparison's strip links its two inputs while open; a closed input reads "Result 1 (closed)" (and an unpinned baseline
or closed other-tab result names the gone side). The comparison itself stays readable when an input tab closes, re-runs,
or a pinned baseline is unpinned, while in-place rebuild actions (Swap Sides, Match, Rows, Layout, Exact text) become
unavailable and say why; if an input closes or is unpinned while a change runs, that change is cancelled.

### Rows of a comparison

**Rows** in the comparison toolbar is **All rows** (every row, unchanged ones uncoloured) or **Changes only** (changed,
added and removed rows). New comparisons use **Options › Query Results › SQL Server › Results to Grid › Comparisons ›
Rows of a Comparison** (`queryResults.compare.rows`, All rows by default); the toolbar changes one comparison in place.
With Changes only and no sort or filter on the comparison, a dashed rule above a row marks unchanged rows left out before
it, and one under the last row those after it; the row's number names them ("312 unchanged rows hidden", "12 unchanged
rows hidden after it") in its tooltip and for screen readers. The toolbar counts the unchanged rows, and says how many
of them Changes only hides ("312 unchanged (310 hidden)"). Rows that differ only by collation stay in view.

When the result memory cannot hold every row, All rows is refused: in the Compare popover it says "Not enough result
memory for all rows." with **Show changes only**; once the popover has closed, the results toolbar says it for that pair,
with Show changes only and Dismiss, until you act, dismiss it, show that pair, close one of the pair or run again (a later
copy or save notice leaves it). A change refused this way says so in the comparison's notices, with Show changes only, which asks that change again
with Changes only.

### Match rows by

**Match** in the comparison toolbar (**Match Rows By…** in More Results Tools and the palette) opens a menu: **Automatic**
(a column unique in both, else whole rows), **Row position** (1st with 1st), **Whole rows** (every compared column equal)
or **Key columns**, a searchable list of the paired columns with their types where you tick up to 16 for a composite key
(arrows move, Space ticks). NULL matches NULL. **Apply** changes the comparison in place; Escape or Cancel closes it.

The match applied to a pair of results, and each swap's, is remembered in the tab for that pair of names, one way round
(the last 64 pairs; closing the tab forgets them). Comparing that pair again from the popover or Compare with Previous
Result matches the same way, and the popover says "Match rows by: ⚷ Id (remembered)". When a remembered key column no
longer pairs, or holds values too long to compare, rows are matched automatically and a notice says so.

### Chips and notices

The chips **+ added**, **− removed** and **~ changed** show only the rows of the kinds pressed (one filter, "Kind: added,
changed", combined with the grid's other filters); a chip with no rows is unavailable. A change keeps the pressed chips,
releasing one whose kind has no rows left and saying so. After them and the arrows the toolbar says, when keys repeat,
"≈ N repeated", then counts the unchanged rows.

Under the toolbar, one line each, the comparison's notices: a change refused or cancelled; a remembered match lost; too
many columns for one row per entry; no rows matched ("No rows matched by Id, so every row shows as removed or added.");
possible matches; too many unmatched rows to look for them; columns not compared; values compared by the part Varia
keeps; values that differ only by collation; two empty results; inputs that were sorted or filtered. Equal results have no
notice: the line under the grid says "no differences" with how rows matched. No rows matched and possible matches offer **Choose key columns…** and, when both sides have as many rows, **Match by row position**. Each
notice has Dismiss, and a dismissed notice stays hidden until its text changes. While an input is closed the notices'
buttons are unavailable and say why.

### The comparison toolbar

Above each comparison's grid: its title, its sides (each a link to that result, − old then + new) with **⇄ Swap Sides**
between them, **Match**, **Rows**, **Layout** (One row, Two rows), **Exact text**, the chips, **Previous Difference**
and **Next Difference** with the position ([Moving between differences](#moving-between-differences)), **Column
Profile** (of the comparison) and **Save Results As**. In a narrow pane the chips first shrink to their sign and count
and the position hides; then Exact text, Layout, Rows, Match, the sides, Column Profile and Save fold away in that order into
More Results Tools (the title, chips and arrows stay; the sides and Match shorten only a little before anything folds), which holds Match Rows By…, Changes Only, One Row per Entry,
Exact Text, Swap Sides, Go to Old Result, Go to New Result, Save Results As and Go to Next and Previous Difference while
a comparison has the focus. Match, Rows, Layout, Exact text and Swap Sides each change that comparison in place: the same result
tab, number and place, renamed when its sides or Exact text change, keeping its column widths (by column name across a
swap, as are the key columns it matched by) and its highlights, which follow their rows; its sort, filters and scroll
reset. Swap onto a pair the run already has the other way round goes to that comparison instead. Open **Output Progress**
to follow a change or cancel it. The comparison toolbar shows the requested settings; while Rows, Layout or Exact text
changes, Automatic keeps the column it matched by, so no control moves. A newer change replaces one still running
and builds on it (Swap Sides then Exact text keeps both). While a comparison is swapped away from its pair, that pair
reads as being compared (its Cancel stops the swap) until the swap lands. If a change fails or is cancelled the
comparison stays as it was and **Output Progress** explains why ("The comparison was not changed: …", "The change was canceled.").
While an input is closed, Swap Sides, Match, Rows, Layout and Exact text (and their commands) are unavailable and say which input is closed; closing an
input while a change runs cancels it ("Result 1 was closed, so the change was canceled."). The Layout setting applies to
new comparisons; the toolbar's Layout changes one comparison. Screen readers hear "Comparison ready: …" when a comparison
is shown and "Comparison updated: …" after a change, with what it matched by and how many rows changed, were added and
were removed, then any notice it newly shows.

### Moving between differences

**Go to Next Difference** (Alt+F5) and **Go to Previous Difference** (Alt+Shift+F5) move the active cell to the next or
previous change, wrapping round: each changed value (on a changed row's + row in Two rows), and each added or removed
row, which is selected whole. A row whose changes are not all listed ("More changes in this row are not listed") counts
its unlisted changes as one more, which selects the row. The keys work while a comparison's grid has the focus; the
palette, the grid's menu, More Results Tools and the toolbar's arrow buttons work from anywhere. The toolbar shows "Change
2 of 31" until the active cell leaves that row, and screen readers hear the same; otherwise it shows the total ("31
changes"), or nothing under a chip or filter until you move. Its room stays the same, so no control moves. Under a chip or
another filter the counts are of the rows shown ("Change 2 of 5 shown"). Some Linux window managers take Alt+F5, macOS
keyboards may need Fn (Option+Fn+F5) and macOS shortcuts may take it; it can be remapped
([commands and keyboard shortcuts](commands.md)).

**Go to Possible Match** (the grid's menu on a row with ? in its gutter, or the palette for the active row) selects the
look-alike row it names, whole. When the chips hide the look-alike's kind it is unavailable ("The possible match is
hidden by a filter"); under another filter that hides it, it says so instead of moving.

While the grid shows every row of the comparison in its own order, a strip beside the vertical scroll bar marks where
the changed, added and removed rows are; pressing a mark scrolls there. A sort or filter hides the strip.

## Tabs

The toolbar's **Results as Tabs** button switches the current query between one group at a time and **Stacked**, which shows
all groups together. You can also use **Results as Tabs** in the palette or the **Window** menu. Stacked scrolls to a
comparison when you make it or ask for one it has, unless you are using another result it would scroll out of view, and
gives it room for its header and about four rows under its toolbar and notices. When its options leave it fewer rows or
notices, it keeps its height, so its toolbar stays in place, until the pane or the results change. Showing another query
and coming back moves nothing either. To size the results automatically again, double-click a splitter between them, or
press **Enter** on it. The arrow keys scroll the stack too when the selected cell would leave the view.
**Show Results** (`queryResults.grid.layout`) in Options sets the default. The button is among the first buttons to
fold in [narrow panes](#narrow-and-short-panes).

![Results as tabs in the Dark theme: three result tabs, Result 1 selected, with its Table and Pivot view tabs and the Pivot shown](images/results-tabs-dark.png)

![The same in the Light theme](images/results-tabs-light.png)

- The top row holds the result tabs, then the comparisons. The row below shows **Table** (or **Plan Set**), the row
  and column counts, any filter chips and **Save Results As**. A **Pivot** and its status share this row. Adding the
  first filter or removing the last keeps the grid in place. A comparison shows its counts and filters at the end of
  the tab row and has Save in its own toolbar.
- Numeric columns (`int`, `bigint`, `smallint`, `tinyint`, `decimal`, `numeric`, `money`, `smallmoney`, `float`, `real`,
  and BigQuery `INT64`, `NUMERIC`, `BIGNUMERIC`, `FLOAT64`) right-align their cells and column headers with tabular
  figures; column names are semibold ahead of their muted monospace SQL types. Transposed grids keep cells left-aligned
  because rows mix column types.
- A comparison's tab reads old → new ("Result 1 → Result 3") beside the comparison icon, each side shortened in the
  middle past 16 characters ("Open ord…sult 1) → Open ord…sult 3)"); its tooltip and accessible name are its full name.
- In a narrow pane the selected comparison keeps its tab with its close button, and its filters are beside the tabs. Its
  row and column counts leave first, then the filters' words are cut short, and last the tab's own name.
- Only the visible grid is mounted. Each grid keeps its scroll position, column widths, selection, orientation,
  sort and filters. If you leave at the bottom or right edge, switching back at the same size keeps that edge in view.
  When a taller pane moves a grid up from its last rows, such as with the output on the right, the grid goes back to them
  once the pane is shorter again, unless you scrolled or chose another row meanwhile. Stacked results do the same.
  A result's tab returns to its last view. New Pivots and comparisons show at once.
- While running, the first result stays selected unless you pick one; after a re-run the same number is selected.
- Find Next onto another view selects it; from a grid (F3) that grid takes focus with the match active.
- Tab close buttons work as caption ones; closing the selected view selects and focuses its Table (after a Pivot), else
  the next tab, else the previous (or the Results tab).
- Arrow keys, Home and End move and select; each row is one Tab stop. No scroll bar wraps the grid; the Messages strip
  opens itself when both tab rows, the grid's minimum height (or a small finished result's) and the strip fit.
- An overfull row scrolls sideways (wheel too), keeps the selection in view and fades the hiding edge.
- In a short pane the two rows of tabs share one row. The selected result’s row and column counts stay beside
  its view tabs as space allows. The run summary still shows the total for the whole query. In the shortest pane
  the tabs fold away. With two or more results, select the number beside **Results** to open **Go to Result…**.
  Choose a result to focus its grid or press Escape to return to the number. A comparison first leaves out the line
  that sums up selected cells to keep room for its toolbar and notices.
- Peek's rows are never tabs.

**Overflow picker.** With tabs hidden, a "+12" button at the row's end opens a themed list of every result (Pivots
indented) and comparison, with a filter box that keeps focus: type words ("27", "pivot 3"; all must match), Up, Down,
Page Up, Page Down, Enter or click to show (its tab takes focus). Escape returns focus to the button or where Go to
Result… was run; clicking outside or leaving closes it (while its query waits at its BigQuery cost prompt it is hidden
instead and comes back after the answer: [Where the prompt shows](bigquery.md#where-the-prompt-shows)). It opens at and marks the shown view, flags out-of-date Pivots,
and keeps your row as results change. It draws only visible rows (the tab row draws at most 64). **Go to Result…**
(Ctrl+Shift+O, ⇧⌘O on macOS; palette, Window menu) opens it anywhere.

![The overflow picker over 30 results in the Dark theme](images/results-picker-dark.png)

![The same in the Light theme](images/results-picker-light.png)

| Command | Keys | Notes |
| --- | --- | --- |
| Next / Previous Result | Ctrl+Alt+Page Down / Up anywhere; Ctrl+Page Down / Up in the Results pane (Windows, Linux) | Wraps; shows the result's last view. |
| Go to Result 1 to 8, Go to Last Result | Ctrl+1 to Ctrl+9 (⌘ on macOS) in the Results pane | Places in the tab row, whatever the names. |
| Next / Previous Result View | Ctrl+Alt+Shift+Page Down / Up | Table ↔ Pivot; not in text boxes (Monaco's column selection keeps them). Focus moves to the grid from a grid, follows from a tab, stays in the editor. |

"In the Results pane" means focus there or in the picker, with two or more results or comparisons; otherwise (Messages
and the plan included) the keys pick query tabs (Go to Query 1 to 8, Go to Last Query, Ctrl+Page Down/Up). When a result command
reveals a hidden grid it brings forward its query, opens output and selects Results in the owning window. In Stacked, result commands scroll to and expand the result
(and focus its grid from a grid); view commands and the picker are Tabs-only.

## Where a result's name shows

A [named result](#named-results) shows its name wherever an unnamed one says "Result 2", keeping the number where needed.

| Surface | A named result |
| --- | --- |
| Result tab | The name, "Result 2" first among the facts beside its view tabs; tooltip "Open orders · Result 2"; accessible names "Open orders, Result 2", "Close Open orders, Result 2". |
| Caption (Stacked) | As a tab; buttons named with the number. |
| View tabs | "Views of Open orders", "Pivot of Open orders". |
| Pivot | "Pivot of Open orders" in title, builder, "Out of date" and Update's tooltip ("Build Pivot of Open orders again from Open orders as it is filtered now"). |
| Comparison | "Differences: Open orders → Result 3" (its tab "Open orders → Result 3"), strip links, columns not compared ("Price (Open orders)"); closed: "Open orders (closed)". |
| Compare popover | Name with "Result 2"; sides "Open orders · Result 2". |
| Go to Result, picker | Name with "Result 2" lighter ("Open orders, Result 2, Table"); filter matches either. |
| Grid | Accessible name "Open orders, Result 2 of 5, …"; a Pivot's or comparison's starts with its own name ("Differences: Open orders → Result 3, …"). |
| Column Profile, splitter, plans | "Resize Open orders, Result 2", "Open orders, Result 2, plan 1"; a Pivot or comparison by its own name ("Resize Differences: Open orders → Result 3"). |
| Memory details | "Query 3 · Open orders · Result 2"; narrow panels cut the query part first. |

- Tabs showing a query-given name (or a Pivot made from one) are at most `--varia-resultTab` wide
  (docs/themes/metrics.md) with an ellipsis; such a caption's name gives way before its facts. A comparison's tab is not
  capped: its sides are shortened in the middle instead. Tooltips keep the whole name.
- The facts of a result (its rows, columns and batch, after a named result's number) are drawn whole or left out, so a cut
  row count never reads as another number. The last goes first and the row count last, after the number. Their tooltip has
  them all. Filter chips shorten before the name does or a fact is left out, until each shows only a letter or two. Without
  room for that either, the last chips are cut off, never Update, Save and Close, and Tab scrolls to a chip that is cut off.
- Two results of one name keep it, with numbers in lists, tooltips and accessible names ("Totals · Result 2"); things named
  after one add the number: "Pivot of Totals (Result 5)", "Differences: Totals (Result 2) → Orders".
- A Pivot's or comparison's title is fixed when made.
- The first-launch query names its result ("Sample Query"); a hot-exit session with the earlier text keeps it, still
  treated as the untouched welcome query.

## Save Results As names and Excel (.xlsx) export

**Save Results As…** saves the focused grid to **CSV (Comma delimited)**, **Text (Tab delimited)**, **JSON**, or native **Excel Workbook (`*.xlsx`)** (local tables in Peek and Properties and windowed BigQuery results stay CSV/TSV/JSON). **Export All Results to Excel…** (results toolbar button, grid context menu, **⋯** More Results Tools, or the Command Palette) exports every in-memory result set of the current query run (up to 64 sheets) into one multi-sheet `.xlsx` workbook, honouring each grid's active sort, filter and transposed view and using each result's `#Name` or `Result N` as its sanitized worksheet name. Windowed BigQuery results must be loaded into memory first (`Load into Memory`) or saved individually as CSV/TSV/JSON.

Native `.xlsx` export streams OOXML directly from the backend with zero third-party packages:
- **Formula injection safety:** all text strings are written as `inlineStr` (never `<f>` formulas), and cells starting with `=`, `+`, `-`, `@`, tab, or CR are marked with `quotePrefix="1"`.
- **Type & precision fidelity:** numbers up to 15 significant digits write as Excel numeric cells (wider `bigint`/`decimal` values and `NaN`/`±Infinity` fall back to text without precision loss), `bit`/booleans write as native Excel booleans, `NULL` cells are omitted, dates `>= 1900-01-01` and millisecond-accurate datetimes write as Excel date serials (including Excel's Lotus 1-2-3 serial-60 offset; `yyyy-mm-dd hh:mm:ss.000` for `datetime`, `datetime2` with scale > 0, and BigQuery `DATETIME`; `yyyy-mm-dd hh:mm:ss` for `smalldatetime` and `datetime2(0)`), and pre-1900 dates, `datetimeoffset`, and sub-millisecond `datetime2(7)` values fall back to ISO text. Carriage returns (`\r`) are entitized so Windows line endings round-trip unchanged.
- **Excel bounds & widths:** the first 1,000 rows (up to 8 MiB) auto-size columns before streaming the remaining rows in constant memory; rows past Excel's 1,048,576-row limit or columns past 16,384 are truncated cleanly and reported in the completion toast.

A save can finish after you switch tabs, run the query again or close its results. Check the notification
for the outcome. **Show results** opens that query's Results pane while the saved result is still available.

**Output Progress** names the view during a copy, for example "Copying Pivot of Result 2… 40%".
The same name is used when suggesting a file name.

| Saved | Suggested file name |
| --- | --- |
| A result | `SQLQuery1-Result2.csv`; a named one `SQLQuery1-Open orders.csv` |
| Its Pivot | `SQLQuery1-Result2-Pivot.csv`, `SQLQuery1-Open orders-Pivot.csv` |
| Drawn transposed | `-Transposed` after it: `SQLQuery1-Result2-Transposed.csv` |
| A comparison | `SQLQuery1-Differences1.csv`, numbered in the order made (a closed one keeps its number) |

- A name keeps its number when it would clash: with another result's name, case-insensitively ("Totals", "totals" →
  `SQLQuery1-Totals-Result1`, `SQLQuery1-totals-Result3`); with another file name ("Result2" beside an unnamed Result 2,
  "Totals-Pivot" beside the Pivot of "Totals"); or when cut.
- Names take at most 64 characters; `\ / : * ? " < > |` become `_`, trailing dots go, and an empty result uses the number.
- The whole stays within 128 characters and 240 bytes with extension: the query tab name gives way first, then the
  result's name, never the distinguishing part (`-Result2-Pivot`).

## Narrow and short panes

The results toolbar uses borderless icon groups separated by hairline dividers, and collapses **White Space** and **Sort
Text By** to compact 1-button popover menus when at their defaults (`Off` / `Value`), expanding into tinted state chips
only when a non-default mode (`Spaces`, `All`, `Chars`, `Bytes`) is active. The run summary keeps the outcome and the row
count while a tool group is left to fold, a run that ended with errors too, and drops whole facts as its room shrinks: the
batches of a script of several, then the time it ended (`at 22:44:51`), the duration, the bytes and cost of a BigQuery job,
and last the rows. Its tooltip has them all. Once every group has folded it may shrink to the outcome's icon. **Output
Progress** and the notice of a finished copy take their room from the summary while they show, so no tool folds or moves
for them. The label of a tool that is not at its default (`1 pinned`, `Spaces`) takes the room of the
summary's facts the same way, up to the outcome, so choosing one does not fold the toolbar while the summary has that room,
and `Completed with errors` stays whole. **Transposed** stays where it was pressed: **Headers** beside it takes the same
room and that of **Export All Results to Excel** and **Results as Tabs**, is cut short in less, and is left to **⋯** where
too little remains.

While a query that showed results runs again, **Results** stays open with its tools in place, disabled until the first
result arrives, and the summary keeps the room the last run's needed until the new run ends. A run that then returns no rows ends in **Messages**. The new grids open at the column widths the last
run's rows needed when the columns are the same, and fit themselves to the new rows; widths you set are not carried over.

Each toolbar folds to fit its own editor group. **Export All Results to Excel** moves to **⋯** (More Results
Tools) first, already in a window of the default size, then **Results as Tabs**. The search box then loses its magnifier, Previous and Next buttons.
Clear stays available. Enter, Shift+Enter, F3 and Shift+F3 still step through matches. **Choose Columns**,
**Transposed**, **Headers** and **Compare Results** fold next, followed by **Sort Text By**, **White Space** and
finally Column Profile, Row Size and Pivot Results. The search field narrows last. When the output pane is narrower
than 730 px, the tools move to a second toolbar row, whether the pane is below or beside the editor. The outcome stays
between the view tabs and the output buttons. In **Messages**, **Execution plan** and **Client Statistics**, the
summary uses the second row.

Use **⋯** to reach folded tools, including **Results as Tabs**, **Choose Columns…** and
**Choose Headers…** while transposed. The menu also includes **Go to Result…**, the Cell Preview and
Column Profile settings, and actions for the active comparison.

When results do not fit the tab row, its tabs scroll and the overflow list holds the rest, so the selected result's rows
and columns stay whole. A pinned column's header shows its name first and ends its type in an ellipsis.

Long names end in ellipses in tabs, captions and Go to Result…; popouts show the same names as the main window.

## Peek's rows

Drawn bare: the grid alone (a caption appears while it has a filter; when the last goes, focus moves to the grid). Copy,
Save Results As, sorting, filters, Keep Selected Rows and Transpose work; Pivot, Compare, Close Just This Result and Close
Results are not offered.

## Transposed

A way of drawing a grid: columns as rows, named in a frozen first column. The view keeps it with scroll, widths and
selection. Nothing is stored, so it follows sort and filters and works while rows arrive.

| Command | What it does |
| --- | --- |
| Transpose Results (`output.transpose`) | Toggles. The toolbar's Transposed button and the grid menu's Transpose › Transposed show the state. |
| Transpose Selected Rows (`output.transposeSelectedRows`) | Keep Selected Rows, then transposes. If the filter refuses (more than 4,095 rows or 256 ranges), fails or is replaced first, nothing changes. The filter stays until its chip is removed. |
| Transpose Using Column as Headers (`output.transposeWithHeaders`) | Heads each drawn column with a column's value, and transposes: the column under the pointer from a menu, else the active cell's. |
| Choose Headers for Transposed Results… (`output.transposeChooseHeaders`) | Lists Row number and every column, on the current choice. The toolbar's Headers button opens it. |

They act on the menu's grid, else the focused one, else the query's last-focused. Results, pivots and Peek grids can be
transposed; comparisons and plan sets cannot.

- Header values read as pivot column groups: `NULL`, `(blank)`, cut at 128 characters; "Row N" until read. The header
  column is still drawn as a row.
- The first 4,095 rows are drawn. With more, the strip says "Showing the first 4,095 of N rows as columns"; Find Next onto
  a later row says so and does not move.
- Sort, Filter, Copy Column Name and Open Value act on the result's own column and row. Fit Column fits the drawn column
  under the pointer, or the name column.

## Copying and saving a transposed view

- Each line is one result column, values in the current sort and filters; a selected block copies as that block.
- With headers, the first line is `Column`, `Row 1`, `Row 2`… and each line starts with its column name. A header column's
  values name the rows as shown (`NULL`, `(blank)`, binary as hex, at most 128 characters; repeats get `_2`, `_3`…), and
  it is still written as a line.
- JSON: one object per column, values as text, NULL as `null`.
- The first 4,095 rows are written; the toolbar says how many were left out.

## Discard results after execution

**Discard results after execution** (Tools › Options › Query Results › SQL Server › Results to Grid) reads rows and keeps
none. The status bar's **Results discarded** opens Options at the setting.

- A run that kept nothing shows how many sets were read. Choose **Turn off Discard results** to move focus to
  **Execute again**. It runs the query that owns the notice, using the same selection and connection rules as
  its Query Bar. Turning the setting off through Options returns focus to the active document.
- While running, the notice says rows are not being kept.
- With a plan, the Execution plan view opens as usual with the notice on its Results tab ("Results, not kept"); the
  completion announcement gives the counts.
- Select Top 1000 Rows from Object Explorer behaves the same.
- A run started with discard off never shows this notice, even when it reaches the result-set limit.

![The Results view after a discarded run in the dark theme: Results were not kept, with Turn off Discard results, and Results discarded in the status bar](images/results-discarded-dark.png)

![The same view in the light theme](images/results-discarded-light.png)

## Multi-server Summary, Combined and Messages

Multi-server and Cross-Engine runs add a **Summary** view (in both Tabs and Stacked layouts, including pure-DDL/DML runs), an automatic **Combined (`k/N`)** derived grid with a prepended `_server` column (supporting Sort, Filter, Search, Column Profile, Pivot, Transpose, Copy and Save Results As, with **Rebuild** / **Close** notices when a source server's result closes), rolled-back preview banners on canceled/rolled-back coordinated transactions, **Compare Results…** pairing directly from Summary or Combined, and a sibling server filter bar above Messages that stays out of **Ctrl+A**. See [Multi-server and Cross-Engine queries](multi-server-query.md#composited-results-combined-compare-and-messages).

## Reading Messages

If opening **TXN**, committing or rolling back reveals a lost SQL Server or BigQuery session, **Messages** opens
with the error. **Completed** describes the earlier query. If the server could not confirm a commit, check the
data before running the work again.

The **Messages** tab holds the run's log. A query that returns results also shows its messages in a strip under
**Results** when there is something to read beyond row counts:

| The run | Messages |
| --- | --- |
| Returns no results | Only in the **Messages** tab, which opens by itself. |
| Returns results, with only row counts and Varia's own notes | Only in the **Messages** tab. |
| Returns results and an error, `PRINT` or `RAISERROR` output | Also in the strip, which opens by itself when the grids have room for it, with the first error's heading and text in view. In a shorter pane it stays one line, with the first error in it if there is one. |
| Returns results and is canceled by you | In the **Messages** tab, in red. The cancel does not count as an error, and does not show or open the strip. When Varia asked BigQuery to stop the job, its note about the job and what it may still bill also shows in the strip, closed to one line. |
| Returns results and other SQL Server messages, such as warnings or `SET STATISTICS` output | Also in the strip, closed to one line. |

A result that a cancel, a timeout or an error stopped early says which under its grid. The rows read before that stay.
When the run also raised an error before the cancel or the timeout, the line names both, since either may have stopped it.
In a multi-server run each server's result says how that server's part ended, or that a failure on another server stopped it.

A multi-server run always has a Summary under **Results**, and a run whose results were discarded says so there. Their
messages follow the same rules as those of a run with results. A successful run with no results but an actual plan opens
**Execution plan**.

Click the strip's line to open or close it. Closing it lasts for this run. Opening it also applies to later runs, even
those with only row counts, until you close it. When you run the query again, the line stays where it is, closed, and says
"Messages · running" until the run ends or prints something to read. Only then does it open. A pane too short for the
grids and the strip still starts it closed. After a run with only row counts, closing the strip removes its line, and
the messages stay in the **Messages** tab.

Drag the divider at the top of an open strip to resize it, or focus the divider and press **Up** and **Down** (with
**Shift** for larger steps, **End** for the tallest). By itself the strip shows a few lines. You can make it taller, as
long as a grid keeps its header and about four rows (a cut-off result among several stacked ones may keep fewer).
Double-click the divider, or press **Home**, to return to automatic sizing. The height belongs to the query tab, and
returns when a pane too short for it has room again. Until then the strip is shorter, or closes to its line if you
didn't open it in this run. The divider doesn't respond while the pane has no room to move it.

The full **Messages** log and the strip under **Results** remember separate selections, scroll positions
and server filters for the current run. You can read an earlier error in the strip while the full log follows
new messages. If you scroll up to pause, switching tabs keeps your place. Scroll back to the bottom to follow
new messages again.

Each goes to the first error once, so coming back to it leaves you where you were. The strip does so as soon as the error
arrives. The full log does so the first time you show it after the run has ended. If it is already open when the run ends,
it doesn't move.

**Close Results** releases the grids and keeps the log. Running the query again starts a new log.

## Error source navigation

Errors with a location in the submitted query have **Go to Line** in Messages (keyboard, or double-click the error), which
focuses the query at that line, allowing for selection and `GO` batch offsets. Editing disables the old location;
re-executing replaces it. Copying Messages copies only text. Procedure-relative errors and batches that can run nested
SQL have no link (SQL Server may report a nested line); errors without a location, cancellation and connection failures
stay plain messages.

## Live selection summary bar

Result grids with rows and full-panel local grids reserve a 24 px footer so selecting cells keeps the grid height stable.
A grid too short for its header and a row above the footer (two rows in a comparison) shows no footer.

- **Live metrics:** Selecting two or more cells displays right-aligned chips for **Cells**, **Non-NULL**, and **Distinct**, plus **Sum**, **Avg**, **Min**, and **Max** when numeric cells are included (plus **Non-finite** if `NaN` or `±Infinity` values are present).
- **Precision.** The worker summarizes up to 2,000 cached cells using exact decimal arithmetic. Larger or uncached selections and SQL Server float and real columns use the backend, with a 500 ms or 1,000,000-cell scan limit. Windowed BigQuery selections past cached pages display **Windowed**.
- **Estimates.** A tilde marks an estimated distinct count, including when long values were sampled. If a floating-point sum overflows, the summary shows **Partial** and omits the sum and average.
- **Click to copy:** Clicking any metric chip copies its exact raw value (no grouping commas) to the clipboard and shows a transient toast confirmation.
