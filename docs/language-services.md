# SQL language services

Varia supplies SQL Server **completion, hover, and live error checking (diagnostics)** 100% in-process using Microsoft's
`ScriptDom` (`TSql180Parser`) and the Search Objects in-memory index (`IndexLookup`,
[object-search.md](object-search.md#editor-lookup)), across all SQL Server authentication modes (SQL Login, Windows
Authentication, and **Microsoft Entra ID**) as well as disconnected tabs (syntax checking and built-in/script-local
completion & hover). BigQuery queries are GoogleSQL, which completes from the Search Objects index
([Completion from the index](#completion-from-the-index)) and is described in [googlesql.md](googlesql.md).

SQL Server language services run directly inside Varia's .NET backend with zero external language-server child processes,
separate installation, path setting, or first-launch download.

## Query hints

Pause after typing a SELECT to see muted labels beside the expressions. The labels belong to the editor.
Copying, saving or running the SQL leaves them out. The analysis runs locally. It never executes a statement,
requests a BigQuery estimate or loads a table on your behalf. A click on a label, or on the gap beside it, puts the caret
in the SQL there, as a click on the text does. A label that is a button still does its own action.

To select a rectangle with hints visible, hold **Ctrl+Shift+Alt** on Windows or **Command+Shift+Option**
on macOS. Press **Up** or **Down** to change the height and **Left** or **Right** to change the width.
New labels that would shift the selected columns wait until you finish the selection.

**Smart** visibility shows selected hints automatically. The examples below use the default wording.
Under **Options › Text Editor › Query Hints › Inline** or **Statements**, set **Label Detail** for each
hint to **Brief** or **Detailed**. With the default compact statement density, choosing **Brief** for
**Execution Duration** shortens `Elapsed 42 ms` to `42 ms` while keeping the full names of result links.

Suppose the SQL Server schema index shows that `dbo.Sample` has a `tinyint` column named `a` and a
nullable `varchar(64)` column named `b`. Under **Options › Text Editor › Query Hints › Inline**,
set visibility to **Always** for **Output Type**, **Nullability** and **Ordinal Column References**.
Try this query in the editor.

```sql
SELECT
    a,
    b
FROM dbo.Sample
ORDER BY 2
```

The editor places `tinyint` after the comma and `varchar(64)` beside `b`. The sort position points
to `b`. By default, all three labels share a column and `nullable` sits in the next column. Each
label has a soft background in its theme color. [Appearance](#style-the-labels) controls the style
and alignment.

Use a single-target SQL Server or GoogleSQL query. A supported literal or cast can have a type even when
disconnected. A column needs current, unambiguous metadata. A missing hint means the editor could not prove
the fact, the site is filtered out or there was no room. **Inspect Query Hints** in the Command Palette
lists eligible labels with their source, including labels that would wrap or overlap SQL. Choose an entry
to move to the expression, or select an action to invoke it.

If a long script reaches the analysis limit, put the caret on a statement that has no hints and choose
**Inspect Query Hints**. The editor can make one more local analysis request for that statement. It uses
the current text and the same metadata, without running SQL. Moving outside the statement restores the
original hints. With **Command** activation, starting a trace can recheck the inspected statement once.
Following a trace to an earlier definition keeps the trace available so you can return to its origin.
Clear the trace there or move away manually to restore the original hints.
Moving the caret alone never requests another part of the script. The **Maximum items to
display** setting still applies. If the inspector names that limit, raise it in Query Hints options or
work with a shorter script.

| Inline hint | What to look for |
| --- | --- |
| Output type | Smart highlights the current column, renamed outputs and supported expressions. Choose whether to include literals, casts, direct columns, length, precision and scale. |
| Nullability | Show nullable expressions, changes caused by joins or both known states. Compact symbols use `?` for nullable and `!` for non-nullable. An absent label never guarantees a value. |
| Ordinal | See which output `ORDER BY 2` refers to. GoogleSQL can also label numeric `GROUP BY` positions. Choose the alias or the source expression. A wildcard of unknown width stops positional matching. |

In GoogleSQL, try `SELECT @input AS example`. Open **Parameters**, choose `INT64` and enter `42`.
The output type hint shows `INT64`. It can also show a bound array type or a positional parameter's
type. The label never includes the value. A missing or invalid binding can leave it blank.
[BigQuery parameter settings](bigquery.md#cost) also apply to estimates and execution.

In BigQuery scripts, local hints continue after top-level `SET` statements. For example,
`SET @@dataset_project_id = 'report-project'; SET @@dataset_id = 'Sales'; SELECT * FROM Orders;`
can show columns from `report-project.Sales.Orders` when the schema is available locally.
Setting the project omits the tab’s default dataset for the whole job. Set the dataset explicitly
or write `Sales.Orders`. If a default comes from an expression or a session temporary table could
hide the table, use a fully qualified path. **Run This Statement** stays hidden when isolating
the query would drop its settings.

### SQL Server expression types

You can leave `SET STATISTICS TIME, IO ON` above a query while inspecting its output types and
common table expressions. Local hints also work after `SET XACT_ABORT`, `SET TRANSACTION ISOLATION LEVEL`
and common lock timeout and deadlock priority settings. Analysis continues after `UPDATE`, `DELETE`
and `MERGE`. A write can stop a column trace at a temporary table without losing its known column types.
**Run Statement** still requires a statement
that can run on its own.

Try `DECLARE @price decimal(12,2), @rate decimal(10,4)` followed by `SELECT @price * @rate AS total`.
The inferred result is `decimal(23,6)`. A `SUM(@price)` in that query's place yields `decimal(38,2)`.
For `@price`, both `ABS(@price)` and `COALESCE(@price, 0)` show `decimal(12,2)`. In `CASE` and `COALESCE`,
an integer literal needs only its own digits alongside a decimal. An `int` variable needs ten integer places.
Adding two `decimal(38,10)` values keeps ten fractional places.
These are SQL Server's [precision and scale rules](https://learn.microsoft.com/en-us/sql/t-sql/data-types/precision-scale-and-length-transact-sql).
A type describes the result shape. A calculation can still overflow or fail.

Under **Output Type**, choose **Computed expressions**, **Aggregates** and **Window functions** separately.
For example, you can keep `SUM(price)` and `ROW_NUMBER() OVER (ORDER BY price)` visible while hiding the
type of `price * rate`. The editor also handles supported casts, concatenation, `CASE`, `ISNULL` and
`COALESCE`. A schema-qualified scalar function needs an indexed return type. String widths use
bytes for `varchar` and UTF-16 code units for `nvarchar`. The editor may omit a type when lengths use
different units, collations conflict, or a parameterization choice could affect precision.

Give inline `VALUES` rows an alias and a distinct name for each column. For example, try
`SELECT d.id, v.label FROM (SELECT 1 AS id) d CROSS JOIN (VALUES (N'A'), (N'Long')) v(label)`.
The editor checks every row to infer `nvarchar(4)` for `v.label`. Use `v.*` to preview the column
list. If a table function or joined subquery has an unknown shape, qualify the other columns
to keep their hints unambiguous.

In a `LEFT JOIN` or `OUTER APPLY`, a column on the right can be null even when declared `NOT NULL`.
A `RIGHT JOIN` can extend the left side with nulls and a `FULL JOIN` can extend both. The editor marks
a change only when it knows the source was non-nullable. Choose **Changed only** to focus on those columns.
The default label `nullable · source not null` distinguishes the result from the original column.
Turn off **Include source nullability** to show just `nullable`.

### GoogleSQL expression types

Try this query with **Output Type** set to **Always** and local inference on.

```sql
SELECT
    [item] AS entries,
    item.x AS qty,
    item.x / 2 AS half,
    SUM(item.x) OVER () AS total
FROM UNNEST([STRUCT(7 AS x)]) AS item
```

The field `item.x` has type `INT64`. Division by 2 produces `FLOAT64`, while this windowed sum returns
`INT64`. Use **Nested Type Depth** to choose how much of the array type to read. For `entries`, depth
0 shows `ARRAY`, 1 shows `ARRAY<STRUCT>` and 2 shows `ARRAY<STRUCT<INT64>>`. The label lists field types in
order, omits field names and can collapse a large or incomplete structure to its outer kind.

When a joined subquery uses `HAVING` or `QUALIFY`, the editor can still show types and sort positions
for independent outputs, even when it cannot determine the subquery’s column types.

The editor can follow indexed nested fields, repeated columns, `UNNEST` elements and offsets. A missing
or ambiguous field path can leave a label blank. A `LEFT JOIN UNNEST` can add nulls even to required
fields. `SAFE_CAST` can also produce a null. The editor needs a verified signature to show the return
type of a dataset-qualified scalar function.

### Compare input and destination types

For `INSERT INTO Contacts (PostalCode) SELECT zip FROM Customers`, **Show target type** can add the
declared type of `PostalCode` to the destination label. The editor uses a known type from a local
declaration, a `SELECT INTO` projection or the available index. If you omit the target list, **Include
omitted target lists** also requires a proven order for the writable columns. A CTE can hide a table
with the same name. In that case the editor omits the destination type. You can still see types on
the input expressions with **INSERT Destination** turned off.

In GoogleSQL, a `STRING(12)` target allows
12 characters and `BYTES(12)` allows 12 bytes. A read of either column shows the base type. The same
rule drops precision and scale when you read a `NUMERIC` or `BIGNUMERIC` column.

For positional `UNION`, `INTERSECT` and `EXCEPT`, choose **Show types** in the set mapping settings to see
the combined result. For example, `SELECT 1 AS id UNION ALL SELECT CAST(2 AS bigint)` combines an
`int` and a `bigint` into a `bigint`. Both mapping options work with **Output Type** turned off. Unknown
wildcard widths or different column counts can prevent matching. A verified position can still have
an unknown result type. In GoogleSQL, the editor can also show the common type of two branches
aligned by name. For instance, `SELECT 1 AS id UNION ALL BY NAME SELECT 2.5 AS id` produces `FLOAT64`.
Choose **Always** for set mappings to see matching positions that Smart skips.

### Check conversions before running a query

Turn on **Use local type inference** and choose **Implicit Conversion** and **Narrowing Risk**
independently under **Query Hints › Inline**. Both work with output types and destination names hidden.

- **Implicit Conversion** marks the operand that changes type. In a SQL Server `WHERE` clause, compare a
  `smallint` column with an `int` column to see `Implicit predicate · smallint → int` beside the first column.
  Filter widening and potentially lossy changes separately. A conversion alone cannot tell you whether
  a query uses an index.
- **Narrowing Risk** compares ranges and capacities. For example, assigning `varchar(128)` to
  `varchar(64)` can show `Width risk · varchar(128) → varchar(64) · bytes`. The actual value might fit.
  Choose width, encoding, precision and scale changes separately. Include explicit casts to review
  expressions such as `CAST('west' AS varchar(2))`. Turn off **Include possible loss** to keep only
  literals known to exceed a width. Different SQL Server collations on `char` or `varchar` can mean
  different code pages, even when the destination is wider. The editor flags possible encoding loss
  when both collations are known and at least one uses a legacy encoding.

Each hint has filters for predicates, joins, writes, expressions and set operations. **Only on columns**
excludes changes to literals or computed expressions. If both hints apply to one operand, the higher-priority
label carries the type arrow. By default, narrowing risks take priority when space is tight.
**Inspect Query Hints** shows both explanations. For an INSERT fed by a set operation, inspect the
warning beside the first branch. If its details say **Combined set result**, the warning applies to the
entire result. A literal that fits in one branch gives no guarantee about the other branches.

Check units before changing an import. SQL Server measures `nvarchar` in UTF-16 code units. GoogleSQL
measures `STRING` in characters and `BYTES` in bytes. A four-character literal is too long for a GoogleSQL
`STRING(3)` write. The write can be rejected. A smaller decimal scale can round a value. Even a larger
precision can leave fewer integer digits when the scale increases. Unknown widths and unresolved
wildcards can leave conversions unlabelled.

When a wildcard feeds an INSERT, the editor can label a specific expanded column, for example
`#2 Code · Width risk · varchar(64) → varchar(8) · bytes`. The number is the output position.
This works with **Expand** and **Preview Columns** turned off. The editor needs the complete column
order and both types. A GoogleSQL `REPLACE` uses the replacement expression’s type. A missing
source or an uncertain match leaves the warning hidden.
### Find the source of an output

Turn on **Column Source** for aliases or all supported outputs. If a common table expression (CTE) named
`sales` renames `Orders.Total` to `amount`, a query that selects `sales.amount AS Revenue` can show
`← sales.amount` for **Nearest** or `← Orders.Total` for **Base**. Choose how much of the name to include
and how many steps to follow. An origin comes from the SQL and can be visible even without a connection.
It does not verify that the source exists or describe the data returned.

Follow supported CTEs, derived tables and temporary objects using the same column trace commands. Set a
source limit or summarize several inputs with a count. Ambiguous names, incomplete expressions and paths
beyond the hop limit can leave an output unlabelled. After a write can change which rows a temporary
table contains, **Base** stops at that table. You can still trace a read to a declared column.
On the right of a SQL Server `CROSS APPLY` or `OUTER APPLY`, an unqualified column can come from the
left input. If the editor cannot establish the source, it leaves the link out. Qualify the column with
its table alias to make a local source explicit.

The output type option for CTEs controls labels inside the definition separately from types in the outer query.

GoogleSQL **Name-based mapping** shows the matching name and position in the first branch of a supported
`BY NAME` or `CORRESPONDING` operation. A name match can change position. Disable **Positional mapping**
to concentrate on those sets, or choose **Only mismatches** to focus on reordered columns.

### Inspect a wildcard

For `SELECT *` or `SELECT t.*`, choose **Wildcard Column Count**, **Wildcard Column List** and **Expand Wildcard**
independently. Each has separate switches for qualified and unqualified stars. **Preview Columns** opens an ordered
list you can filter without editing the query. Choose the maximum preview length and whether to show available types
and warn about repeated names. The total always describes the entire expansion.

Only a complete list from the local editor and available index can produce a count or preview. In BigQuery the count
includes each top-level field once, including a repeated field. A partial schema, a sample shard or a list
of nested paths alone cannot establish that order. A missing hint leaves the
existing Quick Fix available under its usual conditions. An action such as `Expand * · 24 columns`
shows the expansion size and uses the Quick Fix formatting and confirmation limit.
Cancel leaves the text untouched. Undo restores the original star.

BigQuery can also offer `Expand * · wide table` beside a star already flagged by its wide-table advisory.
The shortcut reuses the advisory’s cached columns and confirmation. It requires a current index and
stops after a statement that could change the schema. If the list expires, use the ordinary Quick Fix.
In a session, use a fully qualified table name so the shortcut can identify the source.
Turning off **Expand Wildcard** leaves the cost marker and cost menu available. The table width alone
cannot predict the number of output columns.

An INSERT or set mapping can cross a visible wildcard when every branch has a complete, matching shape.
Start a trace at the destination to follow one particular column through a multi-column star.
**Column Source** prefixes each label with its output name, such as `price ← Orders.price`. Both source labels
and mappings work with the three wildcard controls off. In GoogleSQL, `USING` can contribute more than
one source. A `REPLACE` column follows the replacement expression. If any input is unresolved,
the base source label stays hidden.

### Inspect schemas and references

In **Options › Text Editor › Query Hints › Statements**, choose each count, list and action independently.
Pick one under **Hint to Show**, there or on **Inline**, to see only its settings.
Smart shows a row for the active statement. A temporary declaration can also show its row when you put
the caret on a use. Choose a row item or use **Inspect Query Hints** from the keyboard. If analysis
is incomplete, the list explains why some hints are missing. When space runs out, open the **+** menu
to see more. **Appearance** controls icons, density and the number of items per row.

- **Common table expressions.** Turn on the column count, reference count or **View Schema**. Select a
  reference to reveal its exact range. Choose a column in the schema list to see its expression. For
  example, `WITH sales AS (SELECT 1 AS id) SELECT id FROM sales` has one column and one reference.
  An unknown wildcard width can hide the schema while leaving the reference count available.
- **Temporary tables.** Inspect declarations from this script, including SQL Server table variables if
  enabled. Choose the declaration, uses or both for each hint. A drop and recreation starts a new list.
  Read and write counts cover recognized source references and INSERT destinations. Choose statements
  to count a self-join once or references to count both sites. Either list can jump to each original use.
  Unresolved uses and unsupported statements can prevent a complete count.
- **Indexed objects.** Look for object details beside the first eligible reference in each statement.
  For example, if a query starts with `WITH sales AS (…)` and later uses `JOIN dbo.Orders AS o`,
  `Peek Orders AS o` appears on the JOIN line. The CTE’s own counts stay beside `sales`. Choose
  **Appearance › Object information › Statement row** to group object details on the first line instead.
  Each object hint has its own **Name Qualification** setting. **Include alias** is the default.
  The editor requires a current, unambiguous match in the connected index. SQL Server
  column counts include hidden columns. SQL Server index counts include the physical backing index of
  a key once. BigQuery counts only top-level fields and requires complete field paths. Choose tables,
  views or routines and whether to show repeated references within a statement.

The schema and reference lists use local facts. Unknown types stay blank. Opening **Peek** explicitly
asks the existing object inspector for that object's metadata. It uses the captured object even when
the caret is elsewhere. Editing the text or changing the target retires pending actions.
### Ask SQL Server for the output schema

Open a new connected SQL Server tab with a simple SELECT and clear any selection. Choose **Describe Output
Schema…** from the Command Palette or reveal the statement action. Check the server, database and full text
before choosing **Send to SQL Server**. Cancel is the default. For a supported query, Varia sends the
**entire document**, including literals. SQL Server compiles it for metadata. Varia never runs the query
to discover its schema.

The action supports one restricted SELECT, optionally preceded by simple local declarations, in a document
of at most 32,768 characters. Omit comments and wildcards. An active query session, a transaction or an
unverified table can prevent a description. For a table, use the schema and table name and a login with
database **VIEW DEFINITION**. The inspector lists up to 128 verified outputs. Choose one to return to its
expression. **May be null** means SQL Server could not guarantee a non-null value.

Under **Query Hints › Statements**, turn on **Use verified output facts inline** to apply the response to
matching output types and nullability. Keep **Use SQL Server described schemas** enabled in General.
An inspection identifies conflicts with local inference. Editing, reconnecting, changing the target or
rebuilding its index discards the response. Revealing hints and turning on either setting never send a
description request.

### Read a BigQuery estimate

With dry-run diagnostics enabled, pause after editing a single GoogleSQL query. **Estimated Bytes Scanned**,
**Estimated Scan Cost** and **Estimate Details** reuse a matching dry run. Turning on a hint or opening
**View Estimate** never requests another dry run. For example, you might see `Estimated 5.00 GiB scanned`
and `Estimated $0.03 on demand`. A price uses the existing US on-demand rate and can differ
from actual charges. **Query Execution › BigQuery › Cost › Bytes only** hides prices, including in details.

Choose units for the scan size. For each hint, decide whether to require an estimate above the warning
threshold or include incomplete estimates. Lower bounds are labelled. A missing or simulated estimate never
appears as a numeric zero. These choices leave execution prompts and billing limits unchanged.

**Use BigQuery dry-run schemas** can supplement type and nullability hints when the returned schema matches
every output. Turning it off drops the schema and keeps any matching scan estimate. Turning it back on
waits for the next ordinary dry run. A single statement preview can supply a schema for that SELECT alone.
Open **View Estimate** during a preview to keep reading its details after releasing the preview keys.
An edit, target change, session change or unverifiable statement removes stale evidence. The hints stay
hidden when the session defaults are unknown. Script estimates, remote result estimates and ambiguous
output lists cannot establish a schema for an individual SELECT.

### Review a statement before running it

On a connected tab, clear any selections and choose **Show Query Hints Now**. Next to a statement
such as `SELECT 42`, choose **Run This Statement**. Review the destination, starting position and
complete SQL. Choose **Cancel** or press Escape to leave the query alone. Choosing **Run Statement**
continues through the usual read-only and safety checks. BigQuery also requires a fresh dry run.
A change to the selection, tab, connection or settings cancels that approval. Start again on the
intended tab. The action also stops if a safety check fails or the SQL contains directional
controls that could rearrange the preview.

In **Options › Text Editor › Query Hints › Statements**, **Run Statement** starts on demand.
Choose **Smart** to see Run on the statement at the caret or **Always** to see it on every eligible statement.
With **Limit To** set to **Current statement**, even **Show Query Hints Now** keeps Run on the statement at the caret.
Change the label to **Run** or include the statement kind. Compact and expanded previews both
show all the SQL. **Only verified reads** limits the action to simple expressions without table or
function dependencies. Turning it off also allows supported top-level reads and writes. Always
review what a `WITH` clause feeds. The action shows the statement that consumes it.

Run stays hidden when the session or statement scope is uncertain. A script with multiple SQL Server
batches, a selection, an earlier context change or a required declaration can prevent an exact match.
The action also skips statements with an attached `#Name` result marker or a direct reference to
BigQuery's `@@dataset_id` or `@@dataset_project_id`. Use the regular execution command for those.
If format on execute changes the text, choose the action again to review the new version.

### Revisit a completed statement

In **Options › Text Editor › Query Hints › Statements**, enable the hints you want before running SQL.
After a successful run on one connection, look beside each supported statement. For example, after a
SELECT you might see `Ran just now`, `Elapsed 42 ms`, `1 row returned` and **View Retained Results**. Choose each hint's
visibility, level of detail and priority separately. The **Appearance** page limits how many fit on one line.

If SQL Server reports an unknown column or a division by zero, correct the SELECT and run it again in the same tab.
The next successful run can show its own hints after a read-only SELECT, including one with simple scalar
declarations, or after SQL Server rejects a single SELECT with a typing error such as a doubled comma in the list.
The failed run shows no counts or timings. If a command such as `SET` or `USE` may have changed the session,
choose **Inspect Query Hints** for an explanation. Run the query in a new tab to start a fresh session.

| Statement hint | How to use it |
| --- | --- |
| Last run | Switch between relative time and the completion date and time. |
| Execution duration | Show elapsed time in milliseconds or seconds, or let Varia choose the unit. |
| Row count | Choose returned rows, affected rows or both. For truncated results, the detailed label shows how many rows Varia kept in memory. It can also show rows read from SQL Server or the total BigQuery reported. Windowed results use the BigQuery total without fetching pages. On SQL Server, the affected count can include changes made by triggers. An unknown count stays blank. |
| View results | Return to the [retained grid](results-tools.md#output-travels-with-the-query), even after hiding output. Closing the grid removes the link. Timing and counts can remain. Choose separately whether to include truncated grids and counts. |
| View query history | With [Query History](query-history.md#opening-query-history) recording on, **View in Query History** opens just this entry. Choose **Show All Entries** to clear that filter. **Include whole-run summaries** also allows a link to the saved entry for an entire batch or script. |
| View execution plan | Choose actual plans, estimates or both for SQL Server. Each link opens its retained snapshot in [Plan History](execution-plans.md#plan-history). A **Batch**, **Run** or **Estimate** prefix marks a whole submission. The label includes the batch and iteration by default. For BigQuery, choose **Check BigQuery Plan** to look for [execution stages](bigquery.md#query-plan-stages--slot-timeline). The job ID option is independent of View BigQuery job. A job may have no stages. |
| View BigQuery job | Choose **View BigQuery Job** to fetch that job's details and open [Job History](bigquery.md#job-history) in My jobs. You can include the job ID in the label. |

For several SELECTs, use the result number beside each statement. **Result 2 · View Retained Results** opens the
second retained grid even if the two SELECTs have identical columns. The number refers to the grid in
Results. BigQuery can deliver those grids in a different order from the statements. Use **Inspect Query
Hints** to see all the links when several statements share a line.

Turn on **Include whole-run summaries** separately for Last run, Execution duration, Row count, View results or View query history.
Look for **Batch** on SQL Server or **Script** on BigQuery. Time belongs to the entire execution.
The result picker lists each available grid with its line and column. A total requires complete coverage
and comparable counts across the run. **Include verified child jobs** controls the BigQuery job links
beside individual SELECTs. The script's own job link stays independent.

Varia checks up to 16 SELECTs with explicit output lists, including SQL Server batches separated by
unrepeated `GO`. A batch can start with simple scalar declarations, `SET NOCOUNT` or SQL Server
`SET STATISTICS TIME` and `IO`, separately or together. You can switch TIME and IO off after the
last SELECT in the same batch. `STATISTICS XML` and `PROFILE` can return extra grids, so Varia
skips result links for those batches.
Writes mixed with reads, branches, dynamic SQL, repeated batches and procedures prevent this mapping.
Missing results, uncertain shapes or an incomplete BigQuery child listing can leave only a run summary.
With actual or live plan collection on, a SQL Server batch can show a saved plan or history link without
assigning result grids to individual statements.

These links never run the query again or start recording history. An INSERT, UPDATE, DELETE or MERGE can show its time and affected rows
without a grid link. When the editor can match every output of one SELECT to the result in order,
**Use exact result metadata** on the General page lets returned types and nullability take precedence. Look for **Execution result**
in the inspector. Turning this option off drops those details. Turning it back on applies to future runs.

**Row Count** and **View Results** each have an **Include truncated results** switch. It also applies when
the grid omits BigQuery columns or shortens individual cell values, even if it keeps every row. Inspect
either hint for details. A grid with missing columns cannot supply types or nullability to the editor.

Run hints last only in memory. Editing the text, changing targets or sessions, or starting another run can
clear them. Undoing an edit cannot restore them. A selection must contain complete statements in the editor.
Changing a BigQuery parameter clears the previous run hints, even when the SQL stays the same.
Previews and sessions with uncertain defaults can have no run hints.
If an earlier run changed the session in ways Varia cannot verify, use a new query tab for your next run.

### Preview one common table expression

Use **Show Query Hints Now** to reveal the preview beside a supported definition. The label includes
the name and row limit, for example `Preview CTE sales · up to 100 rows`. Place the caret in
the definition and choose **Preview CTE at Caret** or use **Inspect Query Hints** to choose a label.
The review shows the target, the required earlier definitions and a generated SELECT with TOP in SQL
Server or LIMIT in BigQuery. It leaves out the consuming statement, even when it writes data. Inspection
creates no tab, runs no query or dry run and records no history.

Set **Preview CTE Data** separately under **Text Editor › Query Hints › Statements**. Choose a compact or
expanded SQL review and a row limit from 1 to 1,000. A row limit does not cap BigQuery bytes scanned.
A disconnected tab, an uncertain session, an open or unconfirmed transaction, a selection or an unverified
table, view or function can limit a preview to inspection. Execution requires each referenced column to
resolve to a single local input.
Joins, set operations, duplicate output names and unresolved columns stay inspection-only. Recursive
definitions, parameters and ambiguous table references can hide the preview entirely.

For a verified, self-contained read, choose **Run Preview** to submit the displayed SQL in Read-Only mode.
It uses the source tab’s connection and replaces that tab’s output. Safety checks, billing limits and query
history settings still apply. In BigQuery, both **Run Preview** and the **Run** hint require a verified
estimate before submitting the query. Cancel in the source tab or close
its results as usual. Error lines refer to the generated SQL. Review again if you switch away from the editor,
change the target or open another review while approval is pending.

### Control what appears

Right-click in the editor and open **Query Hints**. **Show Hints Now** temporarily reveals eligible hints
for that editor. Press Escape, edit, leave the editor or use the command again to hide the temporary labels.
Escape dismisses an active editor widget, Peek or a selection first.
Use **Set Visibility for This Tab** for one kind, **Restore Inherited Visibility** to clear those choices,
or **Toggle Hints for This Tab** to mute all kinds. Closing the tab or changing dialect clears the temporary
choices. You can assign shortcuts in Keyboard Shortcuts.

Under **Options › Text Editor › Query Hints** choose a general mode, set each hint independently and override
it for either provider. The first explicit choice wins, in order from tab to provider to hint to general.
Off stays off during reveal. On demand waits for reveal or a configured modifier hold. Current statement
follows the caret. Always includes every eligible site within the configured limits. Selection and statement
filters apply even during reveal. Turning off the master switch stops hint analysis and clears visible labels.

Each edit clears the old hints immediately. Running a query leaves the hints within the text in place until new
facts replace them, so the SQL does not move. For a BigQuery query that is often when the run ends, because its session
answers nothing else meanwhile. The actions at the end of a line go when the run starts. Those of a BigQuery query whose
SQL is not fully known during the run come back when it ends. With **Appearance › Wait for typing pause** on, set
**General › Typing Pause** to choose how long to wait after the last edit before checking for new hints.
Turn it off to use the 100 ms minimum. Turning it back on restores your saved delay.

Choose **Per-hint settings** to apply a preset across both providers, or target the overrides
for one provider. Preview the changes and include existing customizations only when you want to change them.
Undo a preset in the draft, or cancel to discard pending changes. If another option hides an edited field,
**Modified** still lists its pending value and lets you revert it.
The existing **Expand `*`** Quick Fix remains available independently.

### Style the labels

Open **Options › Text Editor › Query Hints › Appearance**. Under **Label defaults**, choose a style,
font size and text opacity for inline hints and statement actions. **Soft fill** adds a faint tint
behind the text by default. Other styles show **Middle dot** (`· tinyint`), **Angle marks** (`⟨tinyint⟩`),
**Plain text** (`tinyint`) or **Brackets** (`[tinyint]`).

**Show action icons** includes **Preview Columns** and **Expand \***. Turning the icons off keeps
the same actions available. If the inspector reports a full hint cache, close an editor you no longer
need and choose **Inspect Query Hints** again.

Under **Customize a hint**, select one kind to override any of those choices. **Inherit** follows the
shared setting. Pick separate dark and light colors or enter a six-digit hex value such as `#265584`.
Clear either field to follow that theme again. The previews show the requested font size and contrast
against the built-in themes. The editor reduces oversized labels to fit the SQL line height.
Aim for at least 4.5:1 and check the editor if you use a custom theme. With a Windows contrast theme on,
every hint takes that theme's colors instead.

**Reset Appearance** clears just that hint's overrides and keeps its visibility.

Set **Alignment** and **Maximum Alignment Gap** for all hints on **Query Hints → General** or under
**Appearance → Layout and visibility**. Both pages share the same settings.
**Alignment** defaults to **Statement**. This lines up trailing output
labels with position hints in `ORDER BY` and, in GoogleSQL, `GROUP BY` within each statement. Choose
**Projection group** to align only consecutive outputs within each projection, **Editor** to align across
queries in the editor, or **Off** to keep hints beside their expressions. Additional columns of labels
line up where space allows. When alignment is on, **Maximum Alignment Gap** limits the space between SQL and labels.
A label sits right after the value it describes. It comes before a comma that has more SQL after it on the line,
as in `SUBSTRING(name, 1 [start], 3 [length])`, and after a comma that ends the line.
Put one output on each line. Indentation can use tabs or spaces. With **Word Wrap** on, labels align
when the extra space fits on the line. A long expression can keep its own label close while shorter
lines still line up. Multiple labels on the same output can also align.

Moving the caret updates available actions without clearing unchanged labels. A text selection highlights
the SQL and leaves the labels and their alignment gaps clear. Copying still copies only the SQL.
**Maximum Hint Width** defaults to 400 pixels. **Statement Density** set to **Full** adds context
to statement labels even when you choose **Brief** for individual result links.
See [the settings reference](settings.md) for individual controls.

### Check arguments and joins

Use **Positional Argument Names** to see what each value supplies. In SQL Server,
`SUBSTRING('Seattle', 2, 3)` uses 2 for the start and 3 for the length. In GoogleSQL,
`SUBSTR('Seattle', 2, 3)` labels those positions `position` and `length`. Limit labels to literals,
hide names that match the expression or choose built-ins, user-defined functions and procedures
separately. Qualified functions and `EXEC` or `CALL` need one known, complete signature. Named or
dynamic calls, uncertain overloads and unsupported built-ins can leave the arguments unlabelled.

Use **Join Relationship** to follow a declared foreign key (FK) from the referencing alias to the
referenced alias. For example, `o.CustomerId = c.Id AND o.TenantId = c.TenantId` can match both
columns of a composite key. A **Unique target** label requires a verified SQL Server unique key
covering the referenced columns. A declared key alone cannot predict the number of returned rows.
SQL Server keys that are disabled or untrusted appear as declared. BigQuery keys always appear as unenforced.

**Partial Composite Key** works independently. If a query joins the same tables only on
`o.CustomerId = c.Id`, the hint can show `FK also uses TenantId`. Choose missing names or a matched
count. Hover or use **Inspect Query Hints** to preview the other comparison without changing the query.
If the full comparison is too long, the warning stays visible without a preview. A partial join
may be intentional. The editor needs a single unambiguous key and direct equality comparisons
between two qualified tables. Casts, explicit collations, temporal queries, OR conditions and
competing keys can hide the hint.

### Review INSERT and set operations

Use **INSERT Destination** to see the name of the target beside each SELECT expression or VALUES item.
In `INSERT INTO T (city) SELECT town FROM A UNION ALL SELECT place FROM B`, look beside `place`.
`UNION #1 → town` maps it to the first output of the first branch. `→ INSERT city` identifies its destination.

Add target numbers or table names, hide exact matches and choose whether to label the first VALUES row
or all rows. **Set Operation Mapping** compares each branch with the first one. Choose which operators
and branches to include, or show only mismatched names. A type on a branch describes that expression
before the set operation combines inputs. An unknown wildcard width, a missing target list or unequal
column counts can leave positions blank.

When you leave out the column list, **Include omitted target lists** uses a plain local table
declaration or verified SQL Server table order. Identity, hidden or generated columns and uncertain
write rules can prevent a match. For a permanent BigQuery table, specify the columns explicitly.
A shared table name never acts as the trace location for an individual omitted target.

Under **Query Hints › Tracing**, choose caret, selection or command activation. **Trace Query Column**
follows the focused column through proven inputs, set branches and destinations. **Inspect Column Trace**
opens a list of linked locations for the current editor selection, even if focus is in Results.
Moving focus away while the list loads cancels the popup. Use **Next Trace Hop** and
**Previous Trace Hop** to navigate directly. **Return to Trace Origin**
restores the starting selection. You can pin the highlight, limit the walk, hide sibling branches and
change the highlight style. Escape, **Clear Column Trace** or an edit clears a pinned trace.

## Using IntelliSense

- **Completion.** **Ctrl+Space**, or a provider trigger character such as `.` (and `` ` `` in GoogleSQL). Suggestions use the query tab's
  connection and database; switching tabs does not change another editor's pending request. Suggestions show the identifier
  name with right-aligned kind/type metadata. To include plain words alongside IntelliSense, go to **Tools › Options ›
  Text Editor › Monaco Advanced › Document Word Suggestions**. The default is **Off**. Choose **Current query** to match
  the prefix you type against words in this script, including comments and strings. **Open queries** also checks other
  queries in the same language. When a SQL or GoogleSQL suggestion starts with the typed prefix, Varia leaves
  plain words out so that a word from a comment cannot displace the keyword, column or table. Keep typing to see
  words once the prefix no longer matches. Matching runs locally, even when disconnected. Each list adds up to 100 words, each at
  most 128 characters. Other queries share a 250,000-character budget and scripts too large to fit are skipped.
  Accept suggestions with **Tab**, **Enter** or click. In a list that opened as
  you typed, Enter starts a new line instead when accepting would not just finish the word you are typing:
  - the highlighted suggestion is the typed word but for case or brackets (a typed `total` stays `total` rather than
    becoming `[Total]`, and a typed `select` stays `select`; a function's parentheses, a qualified name and quotes the name needs, such as `[User]` for a
    typed `user`, are still inserted; BigQuery matches dataset and table names case-sensitively, so there only the same
    case counts);
  - the highlighted suggestion does not start with the typed word: a fuzzy match is a guess at another word, so
    `SET NOCOUNT ON` never becomes `OBJECT_NAME`, nor `BEGIN TRAN` `TRUNCATE` or `SELECT name` `DB_NAME`;
  - the typed word is already a whole keyword or type and the suggestion is not that keyword continued by more keywords,
    so `END TRY` never becomes `TRY_CAST`, a column's `DATE` `DATEADD`, nor `WITH` `WITH (NOLOCK)`, while `GROUP` still
    accepts `GROUP BY`. Where only an object's or member's name can go (after a dot; after `FROM`, `JOIN`, `UPDATE`,
    `DELETE`, `INTO`, `MERGE`, `EXEC` and the like; a database after `USE`; an insert's column list), such a word is the
    start of a name, so `t.order` accepts `OrderId`, except a keyword that can come first there (`MERGE INTO`,
    `DELETE FROM`, `UPDATE TOP`, `FROM OPENJSON`; in BigQuery also `CREATE TABLE IF` and `FROM UNNEST`). Where only a
    data type goes (`DECLARE`, `CAST`, `CONVERT`, a routine's parameter, a column's type in a table definition,
    `ALTER TABLE ... ADD` or `ALTER COLUMN`, `OPENJSON ... WITH`, a function's `RETURNS`; in BigQuery also `ADD COLUMN`,
    `SET DATA TYPE`, `ARRAY<...>` and `STRUCT<...>` fields), only a type's name is whole, so `DECLARE @x in` accepts `INT`;
    elsewhere a word that is only a type's name does not stop a keyword it starts, so `dec` accepts `DECLARE`;
  - the typed word is a single letter, except after a dot: it is most likely a name or alias (`SELECT a, b, c` never
    becomes `COUNT`, nor `UPDATE o` a table whose name starts with `o`);
  - nothing is typed yet, except just after a dot (a closing backtick never accepts the list's first item);
  - the typed word may be a new name and you have not moved through the list, so `FROM dbo.Orders o` never becomes
    `ORDER BY`. New names go after a table or a `MERGE`/`USING` source, after `AS`, after a select item, after `DECLARE`,
    as a CTE's name and as a table definition's column, including one added by `ALTER TABLE ... ADD` (in BigQuery, after a
    table, after a select item, as a table definition's column or one after `ADD COLUMN`, as a routine's parameter,
    after `RENAME ... TO` and as an option's name in `OPTIONS(`). A single
    letter is always taken for a name; a longer word that starts a keyword which can follow there, or a reserved
    keyword, is not, and Enter then accepts only such a keyword (`wh` accepts `WHERE` but not `WHEN`; after a table,
    `gro` accepts `GROUP BY`). A word in closed brackets or backticks is always a name;
  - the typed word follows a finished value (a name, a literal, a closing parenthesis, `NULL`), where only a keyword can
    come next, and the suggestion is a function or a name: `WHERE x = 1 un` never becomes `UNICODE`, nor
    `OFFSET 5 ro` `ROW_NUMBER`. After `IS` only `NULL`, `NOT`, `TRUE`, `FALSE`, `UNKNOWN` and `DISTINCT` are accepted.

  The keywords Enter would accept are ranked first among equally good matches: at a new-name site the ones that can follow
  (`fr` highlights `FROM`, not `FROM_BASE32()`), anywhere a keyword whose first word is typed (`GROUP` highlights
  `GROUP BY`, not `GROUPING`), and after a finished operand, once two letters are typed, a keyword that can come next
  (`IS nul` highlights `NULL`, not `NULLIF`; `ORDER BY a de` highlights `DESC`; `SET a = 1 wh` highlights `WHERE`, not
  `WHEN`; `ASC` and `DESC` only in an `ORDER BY` at the word's parenthesis level or in a key's or index's column list).
  Inside a `CASE` open at the word's level its own words go first after a value (`CASE WHEN a = 1 THEN 1 wh` highlights
  `WHEN`), and `WHEN` right after `CASE`; where an operand starts they keep their place, so `CASE WHEN EN` can still be a
  column. At a `MERGE`'s top level `WHEN` goes first. What is open is read from the editor's own tokens, so strings,
  comments and subqueries do not confuse it. A word that is a keyword but not reserved counts as a finished value where an
  expression starts (`ORDER BY year de` highlights `DESC`). In SQL Server editors a word that starts its line after a
  finished statement (a value, `DESC`, `COMMIT`, `BEGIN TRAN`, `SET NOCOUNT ON`, `RETURN`, `DEFAULT VALUES`,
  `ON DELETE CASCADE`, a label, but not `TOP 10` or `OFFSET (@p - 1) * @s`) may begin the next one, as T-SQL's semicolon is optional,
  so statement keywords are listed and ranked there (`WHERE x = 1` then `se` on a new line highlights `SELECT`, not
  `SERVERPROPERTY`); while a query or DML statement may go on, its clauses rank ahead of them (`gr` highlights `GROUP BY`,
  not `GRANT`) and its other keywords after them (`co` highlights `COMMIT`, not `COLLATE`; `ex` highlights `EXEC`, not
  `EXCEPT`), and outside one they rank first
  (`IF @x = 1` then `be` highlights `BEGIN`). Statement keywords are also listed after a module's `AS`
  (`CREATE PROCEDURE dbo.p AS`, a trigger's, `WITH EXECUTE AS OWNER AS`), but not inside a view's or an inline function's
  query, which no statement can follow. A statement that ends in a keyword (`TO public`,
  `REPEATABLE READ`, `CHECK_POLICY = OFF`, `REVERT`) lets the next line start one too, and so does a finished table source or column definition (`FROM dbo.T⏎in` still ranks
  `INNER JOIN` first). BigQuery needs a semicolon between statements, so there a new line continues the
  statement. Where an expression starts (`SELECT co`), functions keep their place.

  Some places take only a few keywords, and only those are listed: a column's options after its type in a table
  definition (`NULL`, `NOT NULL`, `DEFAULT`, `IDENTITY`, `PRIMARY KEY` and the like in SQL Server, so `a INT nu` accepts
  `NULL`, never `NULLIF`; `NOT NULL`, `DEFAULT`, `OPTIONS`, `COLLATE`, `PRIMARY KEY` and `REFERENCES` in BigQuery),
  `NULL`, `NOT NULL`, `COLLATE` and `SPARSE` after `ALTER COLUMN`'s type, `DEFAULT` after a BigQuery `DECLARE`'s type,
  a MERGE's actions after `WHEN [NOT] MATCHED ... THEN`, a DML trigger's events after `FOR`, `AFTER` or `INSTEAD OF`,
  `ROWS` and `ROW` after `OFFSET`'s or `FETCH`'s count (an expression too), then `FETCH`, `NEXT` and `ONLY`, a cursor
  `FETCH`'s direction, a session option and its values (`SET NOCOUNT of` accepts `OFF`), an isolation level, a database
  option after `ALTER DATABASE db SET` and `ON` or `OFF` after one, a scoped configuration's options and values, a login's or a user's options after `WITH` or a comma, a `SET` list's next switch, statistics' options after `WITH`,
  an event notification's scope after its `ON`, a permission after `GRANT`, `DENY` or `REVOKE` (`CREATE TABLE` and `VIEW DATABASE STATE` too), a
  securable's class after its `ON` and `TO` after its object, `ALL` after `ENABLE TRIGGER`, a query hint in
  `OPTION (`, `SELECT` after a cursor's `FOR`, `UPDATE` or `READ ONLY` (and `SYSTEM_TIME` after a table) after its query's `FOR` and `OF` after `FOR UPDATE`, a window frame's words after `ROWS` or `RANGE` (`BETWEEN`,
  `UNBOUNDED PRECEDING`, `CURRENT ROW`), a foreign
  key's `DELETE` and `UPDATE` after its `ON` and its actions after them (`CASCADE`, `NO ACTION`, `SET NULL`,
  `SET DEFAULT`, and `NULL` or `DEFAULT` after `SET`), `SELECT` after `UNION`, `EXCEPT` or `INTERSECT`, `INTO` after a cursor's `FETCH ... FROM c`, an
  INSERT's sources (`VALUES`, `SELECT`, `DEFAULT VALUES`, `EXEC`) after its target, hint, column list or `OUTPUT` clause
  (only `VALUES` and `DEFAULT VALUES` in a MERGE), an object's kind after `CREATE` (`CREATE un` accepts `UNIQUE`, never
  `UNICODE`), `CREATE UNIQUE` or `CREATE OR ALTER`, a collation after `COLLATE`, a database's next option after a comma and
  `ROLLBACK IMMEDIATE`, `ROLLBACK AFTER` or `NO_WAIT` after its `WITH`, `WITH STATUSONLY` after `KILL`'s session, a `DBCC`
  command and its `WITH` options, `TRANSACTION` after `BEGIN DISTRIBUTED` (and with the statement keywords after `BEGIN`),
  `ALTER AUTHORIZATION`'s `ON` and `TO` (after `ON` the classes are listed with the objects, since a bare name is an object's, and
  `TO` lists `SCHEMA OWNER` while a typed principal's name stays on Enter), `ALTER LOGIN`'s `ENABLE`, `DISABLE` and `WITH`, what `CREATE
  USER`'s `FOR` or `FROM` maps, an application role's options, `GRANT OPTION` after a grant's `WITH`, and server permissions
  (`BACKUP DATABASE`, `CONNECT SQL`, `CONNECT ANY DATABASE`, `CONTROL SERVER`, `IMPERSONATE ANY LOGIN`, `ALTER ANY ...`); in BigQuery
  `REFERENCES` after a foreign key's columns, `ENFORCED` or `NOT ENFORCED` after a primary key or a referenced table's columns,
  what `DROP` removes, what `ALTER TABLE ... ADD` adds, `COLUMN` after `ALTER VIEW ... ALTER` and `OPTIONS` after its `SET`, and a
  window's `ASC`, `DESC`, `NULLS FIRST`, `NULLS LAST`, `ROWS` and `RANGE` after its `ORDER BY` item, with the operators its expression
  may go on with (`IS`, `AND`, `COLLATE`). Each list reads only its own
  statement's words, so it never reaches the next statement. After `FETCH ... FROM c` or
  `OFFSET 5 ROWS` a new line lists those words with the statement keywords and ranks them first (`int` accepts `INTO`;
  `in` stays `IN`, which an exact match always wins), `ROWS` and `RANGE` rank first after a SQL Server window's `ORDER BY` item, and `OPTION` and `FOR` on a new line after a finished
  query clause, `OPTION` alone after an UPDATE's, DELETE's or MERGE's (`⏎op` highlights `OPTION`, not `OPEN`; one letter
  still ranks `FROM` and `ORDER BY` first, and none of these are listed inside an open `CASE`). An index's, a trigger's or
  statistics' `ON` lists tables, not functions, a database trigger's or event notification's events follow its `ON DATABASE`, and `WHERE` ranks
  first on the line after an index's columns. Where only a name can go but no catalogue
  lists one (a cursor after `OPEN`, `CLOSE`, `DEALLOCATE`, `DECLARE` or `FETCH ... FROM`, a label after `GOTO`, a
  transaction's name, a principal after `TO`, `AUTHORIZATION` or `ADD MEMBER`, the schema, database, role, user, login, view,
  procedure, function, trigger, index, queue or statistics a `CREATE`, `ALTER` or `DROP` names, `BACKUP DATABASE`, `DROP COLUMN`, a
  `GRANT`'s column list, and each later name of such a list, `DROP TABLE`'s and `ENABLE TRIGGER`'s too; in BigQuery a schema, a dropped or altered column and a `LEAVE`, `CONTINUE`, `ITERATE` or `BREAK` label), nothing is
  listed, so Enter starts a new line. At such a place a word is a listed keyword's start even when
  it spells another keyword (`FOR in` accepts `INSERT`). `TABLE` is listed with the types after `DECLARE @t`, a function's
  `RETURNS @t` and an inline function's `RETURNS`. The set operators are listed only after a finished value in a SELECT at the word's own level, and `SELECT` after
  `IN (` or `EXISTS (` ahead of the functions it shares a start with.
  Each keystroke is judged at once, even while the list still shows the previous answer.

  Names compare without regard to case in SQL Server editors, as under the default collations; under a case-sensitive
  collation a typed `orders` still keeps its spelling over a listed `Orders`.

  A word that starts a longer name is still ambiguous: a typed `id` accepts a highlighted `IDENT_CURRENT` when no `id`
  column is listed, and in BigQuery a function's name typed in full (`count`) accepts it with its parentheses. Press Esc
  first, or Tab or the arrow keys to choose deliberately. These rules belong to the SQL and BigQuery editors; Monaco
  editors for other languages (an SSIS Script Task's C#, JSON and XML fields) follow Monaco's own Smart, which accepts
  unless the suggestion is exactly the typed word.

  Inside an unclosed bracket, double quote or backtick (`[Tot` before an auto-closed `]`), Enter always accepts, so the
  name is completed and the caret steps past the closing quote instead of a new line splitting it; only names are listed
  there, never keywords or built-in functions.

  Enter accepts a suggestion you arrow to, and any suggestion in a list opened with **Ctrl+Space**; Tab always accepts.
  The renderer decides this against the word as it is when the suggestion is highlighted, from the place the language
  service reported (where a new name may go, and the keywords that can follow there), so it needs no extra request per
  keystroke. **Accept IntelliSense Suggestion on Enter** (Tools › Options › Text Editor › Monaco Advanced) is Smart by
  default; On makes Enter always accept, Off leaves it for new lines.
- **Exact matches first.** A name that matches the typed word exactly, ignoring case and quoting (brackets or backticks),
  is listed and selected first, above names that merely start with it, fuzzy matches and system objects. Monaco's own
  scoring would otherwise prefer a prefix in the typed case (`orders` would rank `orders_archive` or a lower-case
  system view above `Orders`). Each list is re-ranked as the word grows: a complete answer is reused for identifier
  characters typed at the caret, and a truncated one is requested again.
- **Brackets.** Every column suggestion shows and inserts its name in brackets (`[bob].[columnName]`, `[Order Date]`);
  the bare name still filters, and so does a name after a typed `[` or `"`. A table or other name that is inserted in
  brackets because it needs quoting also shows its brackets. Accepting a suggestion inside an auto-closed `[...]`
  replaces the whole bracketed word, closing bracket included.
- Because each list is requested again as you type, a list opened with **Ctrl+Space** shows *No suggestions* once
  nothing matches, instead of keeping the last matches.
- A table created after the query's metadata was loaded is not suggested until **Refresh Local Cache** (below).
- **Existing object names.** After `DROP`, `ALTER` or `CREATE OR ALTER`, suggestions for procedures, views,
  functions, triggers, tables, sequences, types and synonyms match the requested kind. For example,
  `DROP TABLE IF EXISTS sales.` lists tables in `sales` and `NEXT VALUE FOR sales.` lists sequences.
  Index and trigger targets offer tables and views. After `GRANT`, `DENY` or `REVOKE … ON`, the list includes
  grantable objects in the named schema.
- **Procedure calls and types.** Type `@` at the start of an `EXEC` argument to list the procedure's remaining
  parameters before variables and globals. This works through an indexed procedure synonym. For a name in several
  schemas, completion prefers the procedure in `dbo` unless you type a schema.
  A schema in a type position, such as `DECLARE @i sales.`, offers
  indexed user-defined types, including alias types and table types.
- **Columns, scope & script-local objects.** Columns rank ahead of general suggestions of equal match quality. In-process
  `ScriptDom` (`TsqlScopeReader`) resolves `FROM` / `JOIN` / `CROSS APPLY` / `OUTER APPLY` / `PIVOT` / `UNPIVOT` /
  `OPENJSON` / `UPDATE` / `DELETE` / `MERGE` / `INSERT` sources and aliases, CTEs (`WITH`), derived tables, `OUTPUT`
  `inserted` / `deleted`, script-local `#temp` and `##global_temp` tables (`CREATE TABLE #t`, `SELECT … INTO #t`,
  persisting across `GO` batches), batch-local `@table` and `@scalar` variables (plus procedure/function parameters), and
  mid-script `USE other_db` database switches directly against `IndexLookup` (~1 ms, zero IPC hop, full database
  collation case rules including case-sensitive and Turkish/Azeri dotted-I collations, plus `sys` and
  `INFORMATION_SCHEMA` resource objects). Aliased and multi-source unqualified columns carry their source qualifier
  (`t.[high]`, `b.[high]`; `hi` matches both), and `t.` returns only that source's columns.
  Completion, column hover and procedure arguments accept `database..object`. Query hints use the current
  database's known default schema or a unique indexed `dbo` object when the default is unknown.
  For a synonym, completion and **Expand \*** use columns from one accessible indexed table, view or
  table-valued function on this server, including a target named `database..object`. Expansion still needs
  verified column visibility. Varia does not follow linked servers or chains of synonyms.
- **Table and column positions.** Index keys, included columns, filtered indexes, statistics, foreign keys,
  `REFERENCES`, `ALTER COLUMN` and `DROP COLUMN` use the named table's columns. Trigger code offers
  `inserted`, `deleted` and the target columns for `UPDATE()`. A `MERGE` insert list uses the target.
  `FROM t WITH (` lists table hints. Table-valued built-ins such as `STRING_SPLIT`, `OPENJSON` and
  `GENERATE_SERIES` appear at table source positions after `FROM`, `JOIN` and `APPLY`.
- **FK-aware `JOIN … ON` & cross-DB fuzzy `FROM` jump.** Inside `JOIN … ON |`, `IndexLookup` foreign keys (outgoing,
  incoming, and multi-column composite FKs) suggest the join predicate (`o.[CustomerId] = c.[Id]`) ranked **#1** ahead of
  individual columns. Typing 2+ characters at an unqualified `FROM` / `JOIN` site performs a bounded cross-schema and
  cross-database fuzzy jump (current DB `dbo` → current DB other schemas → other indexed databases), inserting
  `[schema].[Table]` or `[OtherDB].[dbo].[Table]`.
- **T-SQL context sites.** `CAST(x AS |)` / `CONVERT(|, x)` / `DECLARE @x |` suggest T-SQL data types only;
  `DATEADD(|, …)` / `DATEDIFF` / `DATEDIFF_BIG` / `DATENAME` / `DATEPART` / `DATETRUNC` suggest T-SQL date parts only;
  `@@|` (with `@` as a trigger character) suggests curated system globals (`@@ROWCOUNT`, `@@TRANCOUNT`, `@@ERROR`,
  `@@IDENTITY`, `@@SPID`, `@@VERSION`, etc.) while `@|` suggests batch-local variables; built-in T-SQL functions include
  hover signatures.
- **3-level hover.** Hovering a SQL Server **database** segment (or `USE` target) shows index state, collation case rule,
  and schema/object counts; hovering a **schema** shows object counts and sample objects; hovering a **table, view,
  procedure, function, synonym, or table type** shows columns with `PK`/`UK`/`FK`/`IDENTITY` markers, parameters/return
  type, and incoming/outgoing foreign keys; hovering an alias, column, `#temp` table, `@var`, CTE, `@@` global, or
  built-in function shows its resolved schema, type, FK target, or signature. If a synonym points to another
  database whose columns are on disk, the column hover names the database being loaded. Hover again to see
  the column details.
- **Lazy schema preview drawer.** Arrowing through completion suggestions lazily resolves a full schema preview in Monaco's details pane from the local Search Objects RAM index (~1 ms, zero extra SQL Server or BigQuery calls): BigQuery items show their path, discovery tier (`Billing`, `★ Starred`, `Discovered`), rows, size, partitioning/clustering, description, nested `STRUCT` field summaries, and top columns; SQL Server items enrich suggestions with columns, types, `PK`/`UK`/`FK`/`IDENTITY` markers, indexes, and incoming/outgoing foreign keys.
- **Unified status bar IntelliSense popover.** Clicking the status bar's SQL IntelliSense chip opens a Calm Pro popover (dismissible with **Esc** or an outside click) summarizing index and provider health, the shared Search Objects memory budget bar, one-click **Refresh Cache** / **Refresh Local Cache** (`Ctrl+Shift+R`), **Build Index** / **Refresh Index** when unindexed or memory-capped (`CHILDREN_LEFT_OUT`), and **Settings**. On BigQuery tabs it breaks down the 3-wave index (billing, ★ starred, and discovered / memory-capped projects) and checks the health of each `FROM`/`JOIN` table in the active query; on SQL Server tabs it reports `ScriptDom + Index` for completion, hover, and error checking (`ScriptDom (syntax)` when disconnected or unindexed) and indexed database counts. The status beside the title describes the language service only; errors and warnings in the query show in their own row, in the error or warning color.
- Function help and hover cards open above the line, or below it near the top of the editor so that they leave the query
  bar free. A suggestion list on that side then opens under the function help. Where the window has no room there for both,
  the help goes above the line until the list closes.
- Hover and completion widgets can extend beyond a short query panel within the window; each editor owns its widgets
  across split groups, and menus and dialogs stay above them.

### Go To Definition

**F12** scripts the table, view, procedure, function, synonym or user-defined type under the caret as CREATE to a new
query tab; on a column it goes to the column's table, using the statement's aliases. The mouse and Peek work as on an
Object Explorer row ([Peek](object-explorer.md#peek)):

- **Ctrl+hover** (**⌘+hover** on macOS): rest the pointer on a name with Ctrl held and Peek's card opens below it (above
  it near the bottom of the window) without taking focus. **Esc** in the editor, a press outside the card, editing the
  query or another peek closes it; it follows the name as the editor scrolls. Esc first closes the suggestions, Find, the
  read-only message, an SQL issue (F8) or a snippet when the editor shows one, then the card. The card takes the place of the plain hover for that name. Unlike Object Explorer, the editor shows no peek cursor, and pressing
  Ctrl with the pointer already resting on a name does nothing until the pointer moves.
- **Alt+F12** (Peek Definition) opens the same card at the caret and moves focus into it; **Esc** returns to the editor.
  Esc pressed while the name is still being looked up cancels the peek, so a slow server never opens the card later.
- **Ctrl+click** (**⌘-click**), **Open Definition in Peek Tab** on the editor's context menu, or **Ctrl+Enter** in the card
  opens the object in a Peek tab.

Change either modifier under **Shortcuts › Mouse** in Options. Choose a different click for **Open Definition in Peek Tab**
and **Text Editor › General › Add a Cursor With**. If both actions use the same click, the editor adds a cursor.
Options marks the conflict on both pages and asks you to resolve it before saving the change.

F12 and Alt+F12 work in query tabs and Peek's
read-only definition editor; hovering in Peek's own editor peeks nothing, since the new card would replace the one it is
in. Keywords are never looked up on hover, and a hover that finds nothing says nothing. Go To Definition runs in
Varia's backend using ScriptDom and catalog views.

- Names resolve on the query's connection and database as SQL Server resolves them: three-part names in another
  database; a one-part name in your default schema, then dbo, then sys (`sp_who` finds `sys.sp_who`); a column through
  its own query's aliases, not a subquery's. An earlier `USE` changes the database. A column's XML or CLR method
  (`t.Doc.value(...)`) goes to the column's table.
- CTEs, derived tables, table variables and columns a statement declares have no definition. A name matching nothing, a
  temporary object or a linked server's object shows a short status-bar message, never an error dialog.

In a **BigQuery query** the same keys and gestures work, without the backend's SQL Server lookup and without billing:

- Names resolve as [completion](#completion-from-the-index) resolves them, from the connection's Search Objects index: a
  table, view or table function where a table is written, a routine where it is called (`sales.to_cents(price)`), and an
  alias or column's table or view. A one-part name is in the tab's default dataset, a two-part one in the billing project.
  `WITH` queries, subqueries, built-in functions (`NET.HOST(`) and anything the index has not read yet have no definition.
  A `CREATE TEMP FUNCTION` in the script is not in the index: a call to it finds a persistent routine of the same name in
  the default dataset, if there is one. An index busy or failing says so rather than that nothing was found.
- The keys work in BigQuery query tabs only, not in BigQuery Properties' or Peek's read-only Definition editor, which has
  no query connection to resolve names on.
- **F12** on a view, materialized view or routine opens its SQL in a new query on the same connection (in the object's
  dataset when it is in the billing project), read from `tables.get` or `routines.get` as Properties reads it. A table, or a
  routine with no stored body, has no free CREATE statement (Script As › CREATE reads it with a billed query, after its
  cost prompt), so F12 says so instead.
- **Alt+F12**, Ctrl+hover and Ctrl+click open BigQuery's Peek card or Properties tab ([BigQuery › Peek](bigquery.md#properties)),
  on **Definition** for a view, materialized view or routine and where they open today for a table.

### Toggle Brackets and comma placement

These commands read the query's tokens, so text in strings, comments, variables, temporary tables and quoted names never
changes. Each is one undo step, on the editor's context menu, **Edit › Advanced** and the command palette. Toggle Brackets
is available only in SQL Server queries, since GoogleSQL's `[1]` is an array. Move Commas reads a BigQuery query with
GoogleSQL's own tokens: `#` and `--` comments, backtick names, and raw, bytes and triple-quoted strings keep their commas,
`[…]` is a bracket like `(…)`, and `GO` is an ordinary name, never a statement boundary.

- **Toggle Brackets** (**Ctrl+[**, **⌘[** on macOS) brackets every name in the selection, or in the whole query when
  nothing is selected: `dbo.Orders o` becomes `[dbo].[Orders] [o]`. When every name already has brackets, it takes them off
  wherever that is safe, keeping them on reserved keywords (`[Order]`), names that are not regular identifiers
  (`[Order Lines]`, `[1st]`) and `[GO]`. Keywords, built-in function names (a name a parenthesis follows, except a table a
  column list follows), date parts (`DATEADD(day, …)`), type names where a type is expected (`@x int`, `CAST(a AS date)`),
  labels, `geography::Point`, ODBC escapes (`{fn …}`), the JSON functions' `ABSENT ON NULL` and `RETURNING json` (a key before its colon, `JSON_OBJECT(k:v)`, is a name), and the options of `WITH`, `OPTION (…)`, `FOR XML`/`FOR JSON`, `SET`
  statements and cursor declarations, over as many lines as they take, are left alone. In statements about servers,
  databases and security (`CREATE DATABASE`, `CREATE LOGIN`, `CREATE SEQUENCE`, `ALTER ROLE`, `GRANT`, `BACKUP` and the
  like), which are mostly options, only the names are bracketed: `ALTER ROLE r ADD MEMBER u` becomes
  `ALTER ROLE [r] ADD MEMBER [u]`.
- **Move Commas to Front** moves each comma that ends a line to the start of the next item's line, into the last space of
  its indent as Select Top Rows writes columns (`      ,[b]`); **Move Commas to End** moves each comma that starts a line
  to the end of the item before it, ahead of a trailing comment. They act on the selection, or on the statement around the
  caret (between semicolons, `GO` lines and blank lines), in SELECT lists, GROUP BY, ORDER BY, INSERT column lists,
  VALUES rows, parameter lists and any other comma-separated list. A comma alone on its line moves with its line; commas in
  the middle of a line, and those next to a parenthesis, a semicolon or `GO`, stay where they are.

Nothing to change shows a short status-bar message. A query longer than 1,000,000 characters is not changed.

### Lightbulb Quick Fixes

Editable SQL Server (`sql`) and BigQuery (`googlesql`) query editors provide code actions via **Quick Fix…** (**Ctrl+.** / **⌘.**
on macOS, **Edit › IntelliSense › Quick Fix…**, or the editor context menu) backed by `src/renderer/src/editor/sql-quick-fixes.ts`
and the shared `src/shared/completion/expand-star.ts` helper. **Ctrl+Shift+R** (**⇧⌘R**) stays owned by **Refresh Local Cache**.
Automatic margin lightbulb polling only fires when the caret sits on or inside a `SELECT *` / `t.*` wildcard; explicit
invocation (**Ctrl+.** / **⌘.**) surfaces all applicable actions below. On a bookmarked line, use the shortcut or menu
when the bookmark takes the lightbulb’s place in the margin.

- **`Expand SELECT *` / `Expand t.*` (`quickfix`):** Detects `SELECT *`, `SELECT t.*`, `SELECT schema.table.*`, and
  `SELECT project.dataset.table.*` (ignoring comments, strings, multiplication, and `COUNT(*)`, and staying quiet on
  automatic polling / non-preferred inside `EXISTS (SELECT * ...)`), then expands columns in
  ordinal order directly from the cached `language.lookup` Search Objects index (zero extra database round-trips) plus
  script-local `WITH` CTEs and derived tables. Multi-table joins prefix columns with aliases or disambiguated table
  names. In a BigQuery join, use `alias.*` to distinguish a table from a nested field path. The Quick Fix accepts a
  multi-part BigQuery table path only for a single input with no conflicting field or range variable.
  BigQuery `JOIN ... USING (...)` emits each shared key once, unqualified and first. Expansion needs an unambiguous
  key on each side and stops if a later `ON` join introduces a conflicting column. BigQuery `* EXCEPT (...)`
  exclusions and `* REPLACE (expr AS col)` substitutions are preserved in place. SQL Server `HIDDEN` temporal columns,
  nested BigQuery `STRUCT` fields, and pseudo-columns are excluded. SQL Server expansion requires known hidden and
  column-set status for every indexed column. Sparse `COLUMN_SET`, `PIVOT`/`UNPIVOT` (including
  after `JOIN ... ON` or `CROSS JOIN`), ambiguous multi-schema 1-part names, CTE/derived-table nesting deeper than 16
  levels (a CTE wrapping a derived table counts as two levels), and queries exceeding the 64-path lookup or 4,096-source
  traversal cap fail closed with a non-refreshable advisory; identifiers are quoted per dialect (`[col]` on SQL Server,
  `` `col` `` on BigQuery when reserved or special). Expansions above the fixed 200-column cap show a warning toast with
  an **Expand all N columns** action (skipping replacements that exceed the safe expansion budget or 250,000-character
  document limit), and disconnected, missing, or unresolvable lookups while index units are stale surface an advisory
  action with one-click **Refresh Local Cache** (when refreshing can resolve the source).
- **`Qualify Unqualified Columns` (`refactor.rewrite`, explicit invoke, connected indexed tabs only):** Resolves the
  enclosing statement span (widening partial cross-statement selections to cover their full start and end statements) via
  `language.resolveStatement` (`mode: 'format'`) and invokes `language.formatSql` with
  `qualifyColumns: 'qualify'` (Layout OFF) using cached SQL Server or BigQuery catalog metadata, preserving existing
  whitespace and reporting syntax errors or partial selections instead of falling back to whole-document rewrites.
- **`Normalize AS Aliases` (`refactor.rewrite`, explicit invoke):** Normalizes table and column `AS` aliases (`tableAliasAs`
  and `colAliasAs`, Layout OFF) on the active selection (widened to covering statements) or resolved statement span.
  BigQuery `PIVOT`/`UNPIVOT` alias normalization is not performed (unlike T-SQL `AS p`), because GoogleSQL `PIVOT`/`UNPIVOT`
  clauses remain intentionally unparsed.
- **`Format Statement at Caret` (`refactor.rewrite`, explicit invoke):** Resolves the enclosing top-level statement (or
  enclosing `CREATE`/`ALTER PROCEDURE`, `IF`, or `BEGIN ... END` block/module when the caret sits inside one; blank or
  comment lines between statements report **No statement at the caret.**) via `language.resolveStatement` (`mode: 'format'`)
  and range-formats it with `language.formatSql` (up to 1,000,000 characters; in an oversized GO-less T-SQL batch, a
  single statement or top-level block longer than 262,144 characters is refused with an advisory to select the statement),
  preserving base indentation outside top-level blocks.

Every Quick Fix checks read-only state and model version before applying a single undo-stop edit (with surrogate-pair and
CRLF-safe minimal diffing) so typing while an async request runs never clobbers edits.

### Error checking

Runs in-process after a 500 ms editing pause without executing the query (`TsqlDiagnosticService`, backed by `ScriptDom`
and `IndexLookup`). Syntax errors and catalog-binding errors (unknown tables/views, unknown schemas on ready databases,
unknown columns, unknown qualifiers/aliases, ambiguous unqualified columns, duplicate `FROM` aliases) show as red
squiggles. Hover for the message, or use **Alt+F8** / **Alt+Shift+F8** and **Edit › IntelliSense › Next/Previous SQL
Issue**. The status bar reports progress, failures and error/warning counts. Turn it off in **Tools › Options › Text
Editor › Transact-SQL › IntelliSense › Enable error checking**.

- Every edit clears obsolete markers; only results matching the current model version, connection context and backend
  generation show.
- At most 1,000 issues, with an explicit incomplete status when capped.
- Disconnected queries and connections whose Search Objects index is still building get immediate syntax analysis; once a
  connection's index finishes building or refreshes, open SQL tabs automatically re-run diagnostics to upgrade to full
  syntax + catalog-binding checks.
- **Zero-false-positive suppression:** Catalog-binding checks are suppressed when disconnected, when a target database is
  `Absent`/`Building`/`Skipped`, for columns when `CHILDREN_LEFT_OUT` or any source in scope has incomplete columns
  (unresolved objects, synonyms, TVFs without columns, `PIVOT`/`UNPIVOT`, uncreated `#temp` tables, linked-server 4-part
  names), for `sys`/`INFORMATION_SCHEMA` when `SystemObjectsLeftOut`, for dynamic SQL (`EXEC`/`sp_executesql`), for
  pseudo-columns (`$IDENTITY`, `$ACTION`, `$node_id`, etc.), datepart arguments, `ORDER BY` select aliases, and tables
  created or altered earlier in the same script.
- After `sp_rename` or `ALTER SCHEMA … TRANSFER`, Varia skips checks against the old and new object names for
  the rest of the script, including later `GO` batches. A column rename affects its table. Dynamic `EXEC(…)`
  and `sp_executesql` pause catalog checks for the target database unless the command text is a constant
  `SELECT` without `INTO`. Dynamic SQL can change session temporary tables, so Varia also stops
  checking their previous column lists. Syntax checks and checks against other databases continue.
- Diagnostics remember tables and views created inside `CREATE SCHEMA` under that schema, and carry a
  parsed batch’s final `SET QUOTED_IDENTIFIER` across `GO`. Settings in ordinary statement blocks count,
  while settings inside module definitions stay local.
  If the index cannot find a schema or object, check both the spelling and whether the connected login
  can see that name.

### Refresh Local Cache

**Ctrl+Shift+R** (**Command+Shift+R** on macOS), **Edit › IntelliSense › Refresh Local Cache** or the palette rebuilds
the query's metadata cache after schema changes, for its provider, connection and database (or BigQuery datasets). It
preserves unsaved SQL, execution sessions, transactions and temporary tables. On SQL Server it calls `language.refresh`,
which refreshes the database in the Search Objects index (via fingerprint + selective reload, or a full index build if
unindexed, on sessions that sign in again; see [Token age](object-search.md#reloading-a-sql-server-index)), clears the renderer's `LookupCache`, and triggers fresh diagnostics against the updated index; on BigQuery it
clears the connection's `LookupCache` immediately and runs a scoped `explorer.index` refresh for the datasets referenced
by the tab (or its default dataset and billing project). The status bar shows `SQL: Refreshing` (`IntelliSense
refreshing`) and failures; changing the query's target, disconnecting or closing it discards an obsolete result.

### Authentication

SQL Server **completion, hover, live error checking (diagnostics), Go To Definition, and Refresh Local Cache** all
support **SQL Login, Windows Authentication, and Microsoft Entra ID** (using Varia's own connection pools and in-memory
Search Objects index, with zero external language-server processes).

## Completion from the index

A BigQuery tab has no language server: completion and hover are Varia's own, read from the connection's Search Objects
index ([object-search.md](object-search.md#bigquery)) in the backend's memory through `language.lookup`
([ipc.md](ipc.md)). Nothing is sent to Google and nothing is billed. SQL Server tabs use the in-process `ScriptDom` +
`IndexLookup` provider above for completion, hover, and live error checking.

- **Pipeline.** `src/shared/completion/` knows no engine: a grammar reads the caret's statement into a site (an object
  name, a member after a dot, an expression, or a clause site such as `afterFromTable`, `statementStart`, `castType`,
  `datePart`, `systemVar`, `infoSchema`, `joinCondition`, or `unnestArg`) and its scope; `resolve.ts` asks the index for
  the objects the scope names; `complete.ts` and `hover.ts` build the items. A dialect gives quoting, clause-specific
  keywords, how a written name becomes an index path, keywords and functions. GoogleSQL's are
  `src/shared/googlesql/scope.ts` (the reader) and `dialect.ts`.
- **GoogleSQL pipes and loop variables.** Completion uses the inputs while editing a pipe stage. After
  `|>`, a completed `SELECT` or `AGGREGATE` supplies its projections and grouping keys. `EXTEND` adds
  names, `RENAME` and `DROP` update unqualified fields while the input alias still names its original
  row, and `AS` replaces earlier aliases with a name for the resulting rows. After a table function
  (`|> CALL`), the index has no output columns to offer. Completion keeps an explicit result alias
  and can use names added by later stages. The same rules apply inside a FROM-first subquery or CTE.
  A `FOR` record is available from `DO` through the body of its own loop, including the first statement.
- **Objects and cross-project jump.** After `FROM`, `JOIN`, a comma in `FROM` (after a join condition too), `CALL`, `UPDATE`, `INTO`, `TABLE`, `MERGE` and `USING`: the statement's
  `WITH` names, the default dataset's objects, the billing project's datasets and all indexed projects ranked
  **Billing → ★ Starred → Recently Queried → Discovered** (with clear tier descriptions including `Names only · memory cap`
  and `Wave 3 indexing…`; Billing and Starred projects are never truncated behind the 500-item page cap). Once 2 or more
  characters are typed at an unqualified `FROM`/`JOIN` position, a bounded cross-project fuzzy jump (`mode: 'jump'`, up to
  50 hits in RAM) surfaces matching tables, views, routines and models across indexed datasets ranked **Default Dataset →
  Billing → ★ Starred → Recently Queried → Discovered**, inserting compact `dataset.table` for the billing project or
  `` `project.dataset.table` `` for cross-project matches. `x.` lists a project's
  datasets or the billing project's dataset `x`'s objects; `x.y.` that dataset's objects. A date-sharded group suggests
  its wildcard (`events_*`, `Wildcard · N shards, first–last`) ahead of its latest concrete shard (`events_YYYYMMDD`),
  and querying a wildcard (`events_*`) or a concrete shard within the range reads the newest shard's columns
  (`events_*` reads the `events_YYYYMMDD` group even beside `events_summary`; `ev*` over two groups, or a group and a
  table, reads none). Hyphenated project and table identifiers (`my-proj-2`) use a hyphen-safe `wordPattern` so typing
  or filtering across `-` keeps suggestions anchored without breaking subtraction expressions.
- **On-demand JIT hydration.** When **Options › Text Editor › GoogleSQL › Fetch schemas on demand for tables without
  indexed columns** (`textEditor.googleSql.jitHydrate`, on by default) is enabled and a query references a table or routine
  in a tracked project whose columns have not been indexed yet (Wave 3 still running or stopped at the memory cap),
  IntelliSense fetches just that object via `language.hydrate` (free REST `tables.get` / `routines.get`, never billed,
  rate-limited and cached under the shared 512 MiB memory budget with a 2-minute negative cache for 404/403). Unstarred
  external/public projects (such as `bigquery-public-data`) are never fetched automatically; completion and hover offer
  one-click **Fetch schema (free)** and **★ Star project** actions instead.
- **BigQuery pseudo-columns.** Wildcard table references (`events_*`) automatically include `_TABLE_SUFFIX` (`STRING`),
  ingestion-time partitioned tables include `_PARTITIONTIME` (`TIMESTAMP`) and `_PARTITIONDATE` (`DATE`), and external
  tables include `_FILE_NAME` (`STRING`). Pseudo-columns are excluded from `SELECT *` expansion in CTEs and subqueries.
- **Clause keywords, smart context sites and function snippets.** After a `FROM` or `JOIN` table, subquery, `UNNEST`, or alias (`afterFromTable`),
  only valid `FROM`-clause continuations are suggested (`AS` when unaliased, `ON`/`USING` inside `JOIN`, `WHERE`, joins,
  `GROUP BY`, `ORDER BY`, `TABLESAMPLE`, etc. — never `TABLE`, `ABORT`, or data types). At `statementStart` only statement
  starters are suggested; inside `CAST(… AS` / `SAFE_CAST(… AS` (`castType`) only the 22 GoogleSQL types and
  `ARRAY<>`/`STRUCT<>`/`RANGE<>` snippets; inside `EXTRACT(| FROM …)` and the granularity argument of
  `DATE_TRUNC`/`DATETIME_TRUNC`/`TIMESTAMP_TRUNC`/`TIME_TRUNC`/`DATE_DIFF`/`DATETIME_DIFF`/`TIMESTAMP_DIFF`/`TIME_DIFF`/`LAST_DAY`
  (`datePart`) only the valid date/time parts for that function; after `@@` (`systemVar`, with `@` as a trigger character
  while keeping single `@` query parameters quiet) curated BigQuery system variables (`@@project_id`, `@@dataset_id`,
  `@@script.bytes_billed`, `@@error.message`, etc., plus dotted namespace members after `@@script.`/`@@error.`); and after
  `INFORMATION_SCHEMA.` (`infoSchema`) curated metadata views filtered and badged by dataset vs. region scope.
  Non-niladic functions and routines insert `NAME($0)` (skipping `(` if already ahead on the same line) and trigger
  Signature Help (`editor.action.triggerParameterHints`); niladic functions (`CURRENT_DATE`, `CURRENT_TIMESTAMP`, etc.)
  stay bare.
- **Expressions, joins and `ARRAY<STRUCT>` / `UNNEST`.** The columns of every source in scope, the scope's aliases, functions and keywords.
  When two or more in-scope sources share a column name (`id`), unqualified completion emits qualified items (`o.id`, `c.id`,
  each filterable by `id`) instead of dropping the second source's column. `alias.` lists that source's columns,
  `alias.record.` a `STRUCT`'s fields, `NET.` (and the other namespaces) their functions, and `SAFE.` any function.
  Direct dot access on an `ARRAY<STRUCT>` column (`o.items.`) blocks invalid field suggestions and offers an actionable
  `UNNEST(o.items)` replacement instead; inside `UNNEST(…)` (`unnestArg` and `UNNEST(o.|)`), `ARRAY<…>` columns rank at
  the top ahead of scalar columns and keywords.
- **Scope.** `FROM` and `JOIN` items with or without `AS` (after `FOR SYSTEM_TIME AS OF` and `TABLESAMPLE` too), dashed
  projects written without backticks, comma joins, `UNNEST(…) AS x` and an earlier item's array (`FROM orders o, o.items`), subqueries (by their select
  list's names and stars), `WITH` queries (each sees only the ones before it, so one may read the table it shadows), set operations and outer queries' sources.
  An unqualified table is in the tab's default dataset of the connection's billing project.
- **Names** are inserted as GoogleSQL takes them: bare when plain and not reserved, else in backticks. Accepting a leaf
  identifier (`table`, `view`, `routine`, `model`, `column`, `field`, `cte`, `alias`) inside auto-closed `` `…` ``
  consumes the trailing closing backtick so the caret exits cleanly; accepting a container (`project`, `dataset`) keeps
  the caret inside so `.` chaining continues.
- **Hover.** 3-level BigQuery hover: hovering a **project** segment shows its tier (`Billing`, `★ Starred`, or
  `Discovered`), dataset counts, names-only/memory-cap state, and star/refresh hints; hovering a **dataset** shows its
  location (when known), object counts by kind, and sample objects; hovering a **table** or **view** shows its kind,
  tier, path, rows, size, partitioning, clustering, shards, description, and top-level columns with nested `STRUCT` field
  counts (`STRUCT · 3 fields: city, state, geo`, first 40 columns); a routine shows its signature; a column or field shows
  type, REQUIRED and description; an alias or `WITH` name shows what it reads; a function shows its signatures.
- **Index state.** While the index builds, every index-reading list is incomplete, so names read later appear as the word
  grows; the first request on a connection that was never indexed starts a build when Options allows builds on connect.
  `IndexCompletionService` subscribes to `ObjectSearchService` so index builds, manual refreshes, and DDL-stale updates
  invalidate that connection's `LookupCache` immediately (with a generation guard blocking stale in-flight writes). A project
  read by name only has datasets and tables but no columns. The status bar's IntelliSense item says when the index is
  building, refreshing, unbuilt, unreachable or the tab is disconnected (keywords and functions only).
- **Limits.** `language.lookup` takes 16 paths a request and answers 500 items a path by default (2,000 at most, 4,000
  items or 12 MiB estimated UTF-8/MessagePack bytes in all); the renderer keeps answers per connection for 15 seconds (256 at most) and sends at most 4 lookups at once.
  Documents over 250,000 characters get none, and subqueries nested (or `WITH` queries chained through `*`) more than 64
  deep give no columns. One completion merges at most a million `*` columns across its `WITH` queries and subqueries;
  past that the list is incomplete. A table wider than its share is asked again by what is typed (up to 4 prefixes, and
  the first 16 `UNNEST`s' element fields). An `INSERT`'s target lends its columns only to its column list.

## Boundaries

1. Monaco turns its model, cursor and cancellation state into database-neutral requests: document id and version, text,
   a UTF-16 position, and a context naming provider and connection.
2. Varia's validated IPC carries only the supported language operations; the renderer gets no general JSON-RPC interface.
3. A backend provider owns parsing, metadata lookup, document synchronization, and database-specific dialect rules.
   SQL Server's provider (`TsqlLanguageService`) runs strictly in-process inside the .NET backend using `ScriptDom`
   (on a reusable 32 MB reserved-stack parse worker thread with bounded-syntax guards) and Search Objects' `IndexLookup`.

The language context reserves separate fields for database/default schema and project/dataset, so PostgreSQL (search
path) or BigQuery (project, dataset) can supply their own; each must define its own authentication, quoting, catalog
interpretation and capabilities. The reserved identifiers do not enable those engines. Implement a second provider
before promoting any SQL Server-specific assumption into the common contract.

- Each query document has a stable model URI, kept when an editor group switches models or moves between split groups. Completion, hover,
  and diagnostics resolve the requesting model, not the active query. Responses are discarded after an edit, context
  change, close, cancellation or backend-generation change. Query editors stay in the main OS window; other panels
  support [OS popouts](popout-windows.md).
- Credentials stay in the backend. Language services read only the in-memory Search Objects index and never execute
  user query buffers or spawn external language-server processes.

### Execute Current Statement at Caret

**Ctrl+Shift+Enter** (**⌘⇧⏎** on macOS) executes only the SQL statement at the caret (`query.executeStatementAtCaret`), calling `language.resolveStatement` on the slotless `lookup` lane (`StatementScopeResolver` in the backend):

- **While Varia identifies the statement.** Varia checks the active tab, the entire buffer version, the caret and selection, the connection and database, and both statement settings (`withSelection` and `includeBatchSetPreamble`) before executing. If the context changes, Varia ignores the reply and shows a cancellation notice. Review the query and target before trying again. A newer run supersedes the pending one silently. Switching to another app, minimizing Varia or pressing and releasing the preview keys leaves an explicit execution request intact if the same query stays active. Activating another query in a separate Varia window counts as switching tabs.
- **Hold-to-preview (`Ctrl+Shift` / `⌘⇧`).** Holding `Ctrl+Shift` (`⌘⇧`) alone for ~300 ms inside a writable SQL editor previews the resolved statement (`editor.statementPreviewBg`) and any prepended pure preambles (`editor.statementPreviewPreambleBg`) via Monaco decorations, shows them in the query bar's filled scope label (`Statement · Lines X–Y (+N DECLARE)`, or only the lines where the bar is short of room), and on BigQuery tabs triggers a free dry-run estimate for the resolved slice. Pressing any non-modifier key, releasing the modifiers, blurring, changing visibility, clicking, or scrolling cancels the hold immediately (canceling any in-flight resolve via `varia:language-cancel`) so previews never stick or fire during editing chords.
- **SQL Server (T-SQL).** `SqlScript.Parse` partitions batches by `GO` so resolution never crosses a `GO` boundary (placing the caret on `GO` reports no statement). `TSql180Parser` keeps `WITH ... <consuming statement>` atomic, preserves directly preceding `#Name` result-name marker comments, snaps to the preceding statement on blank lines or comments, and preserves enclosing `IF`/`WHILE`/`TRY...CATCH` control-flow guards and `CREATE`/`ALTER PROCEDURE`/`FUNCTION`/`TRIGGER`/`VIEW` bodies rather than silently stripping them. Place the caret in the indentation before a statement to target that statement.
  - Varia includes required scalar and table variable declarations, simple scalar assignments and, when enabled, batch-local `USE` and session `SET` statements.
  - When a SELECT reads a table variable declared in the same batch, the preview can also include direct `INSERT … VALUES` statements that supply its rows. Check the highlighted lines and the INSERT count before running. The Read-Only lock still applies to the entire selection.
  - If earlier steps need a query, procedure, conditional write or another unsupported change, select the complete setup and query explicitly. Varia stops when it cannot rebuild the required values safely. It never recreates a session-scoped `#temp` table.
- **BigQuery (GoogleSQL).** `GoogleSqlScanner.ResolveStatement` splits top-level statements by `;` (respecting strings, comments, `#Name` markers, pipe queries, and `BEGIN...END` scripting blocks), hoists referenced bare `DECLARE` variables to the top of `effectiveSql` separately from external `@named_param` query parameters, includes transitive `CREATE TEMP FUNCTION` definitions via a linear worklist, fails closed on impure `DECLARE`s, dynamic/conditional `SET`s, or > 256 preamble segments, and omits `CREATE TEMP TABLE` with a calm note so single-query dry-run estimation remains intact.
- **Selection handling & line/column mapping.** `queryExecution.statementAtCaret.withSelection` defaults to `'runSelection'` (or `'expandToStatement'`). `effectiveSql` is accompanied by a bounded `lineMap` (at most 256 `{ effectiveStartLine, sourceStartLine, lineCount, sourceStartColumn? }` segments) threaded through `query.execute`, `bigquery.dryRun`, result-name plans, Safety Guardrails, and Read-Only validation so errors, names, and warnings report their original editor lines and columns.

### SQL Formatting (`language.formatSql`)

`SqlFormatService` serves dialect-aware formatting over Varia's shared Wadler-style Doc-IR engine (`SqlFormatCore`), reversible pre-parse sentinel masking (SQLCMD, Jinja/dbt including leading `{{ config(...) }}` model preambles, Dataform, `-- fmt: off`/`-- fmt: on`, and `#Name` result-name comments), and multi-class output verification with 2nd-pass idempotence checking (`SqlFormatVerifier`).

#### T-SQL CST/Doc-IR Formatter (`TsqlFormatter`)

`language.formatSql` formats SQL Server (T-SQL) scripts via `TsqlFormatter` (`backend/Varia.Backend/Language/Formatting/TsqlFormatter.cs` and `TsqlFormatterRules/*`), built directly over Microsoft `TSql180Parser` (`TSqlFragment` + `ScriptTokenStream`) and the shared Wadler-style `SqlFormatCore` Doc-IR — explicitly not `Sql180ScriptGenerator`, so comments, blank-line grouping, River/left clause alignment, and token-level formatting are preserved faithfully. All `TSql180Parser` formatting runs asynchronously on its own dedicated 32 MB reserved-stack parse worker (`TsqlScopeReader.RunOnFormatThreadAsync`, keeping foreground completion, hover, and Go To Definition unblocked) behind iterative pre-parse complexity guards (128 nested parentheses or `BEGIN` blocks, 512 consecutive unary prefix `~`/`+`/`-`/`NOT` operators, 256 chained `.method()` calls, 12 right-nested parenthesized `JOIN (` levels, 1,000 cumulative `ELSE IF` / `ELSE WHILE` branches across currently open blocks (so a 600-branch ladder whose `ELSE BEGIN` holds a 450-branch ladder is skipped at branch 1,001 while sequential sibling ladders after `END`, a sibling `IF`/`WHILE`, or an unnested non-`ELSE` sibling `BEGIN`/`BEGIN TRY` reset cleanly, and mid-statement keywords such as `UPDATE … SET`, `INSERT … EXEC`, `RAISERROR … WITH NOWAIT`, `BACKUP … WITH INIT`, or `ALTER TABLE … ALTER COLUMN` cannot reset the budget) with stack-tracked single-statement `IF`/`WHILE` nesting (including parenthesized `(SELECT …)` / `((SELECT …))` bodies and an orphan-`ELSE` nesting backstop whenever cascade-popped frames precede an unmatched `ELSE`, released on unnested non-`ELSE` sibling `IF`/`WHILE`/block `BEGIN` statements and on block `END`/`GO` while keeping nested `ELSE IF`/`ELSE WHILE` attack chains capped at 128), 50,000 chained binary/boolean operators folded across closing parentheses and comma-separated arguments plus a 120,000 per-statement cumulative operator budget, and 128 pending right-nested `JOIN`s waiting for `ON`), so pathologically deep or oversized expression/method/control-flow/join chains fail closed as `parseError` skipped spans instead of overflowing the stack:

- **Honest class toggles, parse-failure policies, ranges, caps & verification:** Disabling all four style classes (`Layout`, `Casing`, `Normalize`, `Rewrite`) yields exact byte-for-byte identity. Turning `Layout` off runs protected token-level Casing/Normalize in place plus safe AST-backed in-place passes for `colAliasAs`, `tableAliasAs`, and catalog-backed `qualifyColumns` on complete statements (honoring `parseFailurePolicy` without modifying whitespace, indentation, or line breaks); formatting a partial sub-statement selection skips the AST pass and reports a `partialStatementRange` conflict rather than injecting mid-statement semicolons or rewriting truncated clauses, while Layout-only rules report in `report.inactiveRules`. `behavior.parseFailurePolicy` supports `'skipStatement'` (default: recovers valid statements by top-level `;` while keeping same-line trailing comments attached and leaving broken statements verbatim with `parseError` spans), `'casingOnly'` (on any parse error, falls back to protected token-level Casing/Normalize without layout or rewrites while keeping `parseError` spans in `report.skippedSpans` and reporting Layout-dependent rules as `requiresLayout` in `report.inactiveRules`), and `'abort'` (reverts to source SQL with `aborted: true`, a bounded `abortReason`, and `parseError` spans). Every `abortReason`, `skippedSpans[].reason`, and `conflicts[].message` is sanitized (stripping raw user string literals from ScriptDom errors) and truncated surrogate-safely at 480 characters in C# (within Zod's 512-character schema cap). Selection ranges inside large single-batch scripts narrow to the enclosing statement window before parsing—cutting at `;` at matching `BEGIN...END` depth (including inside `CREATE PROCEDURE`/`FUNCTION`/`TRIGGER` bodies), falling back to safe top-level/block statement-starter boundaries when semicolons are omitted, and resolving `lineEndings: 'preserve'` from the full document so single-line ranges inside CRLF documents never introduce bare LF. Candidate output exceeding the 1,000,000-character `maxScriptCharacters` input cap aborts cleanly rather than returning output that cannot be re-formatted (under default expanded layout options with indentation and blank lines, dense scripts above roughly 850 KB typically expand past 1,000,000 characters and abort cleanly). When `behavior.verifyFormattingOutput` is `false`, `report.verified` and `report.idempotent` honestly report `false`. When verification catches a mismatch inside an individual statement, `SqlFormatService` retries with per-statement verification fallback so only that statement falls back to token-preserving formatting (`unsupportedConstruct` skipped span) instead of aborting the whole script; if the second pass hits new parse errors that pass 1 did not have, verification aborts with `"Formatting output does not parse."`. Verification compares a line comment without the spaces and tabs that end it, which `trimTrailingWhitespace` removes (the GoogleSQL printer measures it without them too), so such a comment neither fails a valid statement nor aborts the script.
- **AST-role casing & quoting:** Distinguishes `LEFT()` (`fnCase`) from `LEFT JOIN` (`kwCase`), routes `CAST`/`CONVERT`/`TRY_CAST`/`COALESCE`/`NULLIF`/`IIF` through `fnLikeKwCase`, keeps `IS NULL`/`NOT NULL` on `kwCase`, formats `@@` system functions via `sysFnCase` (never Title-cased), preserves `GOTO` label casing, cases contextual T-SQL keywords (`OPTION` hints, `CURSOR`/`FETCH` options, `SET DATEFIRST`, `NEXT VALUE FOR`, `WITHIN GROUP`, `GROUPING SETS`, `AT TIME ZONE`, `FOR XML`/`FOR SYSTEM_TIME`/`FOR PATH`, `PERIOD FOR SYSTEM_TIME`/`GENERATED ALWAYS AS ROW START`/`HIDDEN`, `ENCRYPTED WITH`/`MASKED WITH`/`HISTORY_TABLE`/`OPENJSON ... AS JSON`, `TRY`/`CATCH`/`THROW`, `ATOMIC`, `INCLUDE`/`ONLINE`, `WAITFOR DELAY`, `WITH NOWAIT`, `COLLATE`), supports `varCase: matchDeclaration` (without mutating `EXEC` named parameter labels), restricts `typeCase` to built-in SQL/system types (`sysname`, `xml`, `geography`, `geometry`, `hierarchyid`; never casing user-defined types or bracketed types), and matches prevailing source case for inserted keywords when `kwCase: preserve`. Tracks `SET QUOTED_IDENTIFIER ON/OFF` across `GO` batches, semicolon-recovery slices, and range prefixes (treating state after SQLCMD `:r` includes as unknown) so double-quoted string literals are never rewritten as `[identifiers]`. `sqlBrackets: strip` checks the full T-SQL reserved and context-sensitive keyword set (including `WINDOW`, `APPLY`, `OPENJSON`, `OFFSET`, `OUTPUT`, `CAST`/`TRY_CAST`/`PARSE`/`IIF`, `MATCHED`, `READONLY`, `THROW`) and legal identifier syntax (never stripping `[order]`/`[from]`/`[window]`/`[Group By]`) while safely stripping `[int]` data-type brackets and normalizing `"quoted"` identifiers to `[bracketed]` when `QUOTED_IDENTIFIER` is on.
- **Safe rewrites & metadata guards:** `whereAnchor` (`1=1`/`removeExisting`, no-op for `TRUE` on T-SQL, `whereAnchorScope`, `havingAnchor`) parenthesizes top-level `OR` predicates (`1 = 1 AND (a OR b)`), yields to leading `AND` over `boolPos: after` with an explicit conflict notice, and never strips `1=1 OR x` or bare `WHERE 1=1`. Metadata-backed `identCase`, `qualifyColumns`, `autoGenAliases`, and `qualifyDefaultSchema` read a weakly-keyed per-`ObjectTable` catalog cache built from the Search Objects index (with per-table column completeness tracking past the 131,072-column cap) and the session's connect-time `SCHEMA_NAME()`, verifying unqualified tables exist in that real default schema before qualifying, skipping `qualifyDefaultSchema` and unqualified-table catalog lookups (`qualifyColumns`, `autoGenAliases`, `identCase`) inside `CREATE`/`ALTER PROCEDURE`/`VIEW`/`FUNCTION`/`TRIGGER` modules whose schema differs from `DefaultSchema` (reporting `requiresMetadata` so SQL Server's module-schema-first resolution is never silently rebound), resolving CTEs/`#temp`/`@tableVar`/correlated parent aliases/`ORDER BY` select-list aliases from the AST, skipping auto-aliasing for tables referenced inside opaque `APPLY`/TVF/`VALUES`/`PIVOT`/CLR-or-XML method call targets (`MultiPartIdentifierCallTarget`)/`CONTAINS`/`FREETEXT` predicates, treating 3-part and 4-part external database/linked-server table references (differing from the connected database) as unknown columns and reporting `requiresMetadata`, suppressing home-DB catalog rewrites after in-script `USE <otherDb>` switches (reporting `requiresMetadata`), skipping `identCase` on case-sensitive/binary collations, never mutating quoted names, aliases, DDL/CTE definitions, or procedure parameter names, and reporting deduplicated ambiguous columns under `leaveAndReport`.
- **T-SQL semantics, modules, comments & layout:** Formats `SELECT`/DML/DDL, `CREATE`/`ALTER PROCEDURE`, `VIEW`, scalar & table-valued `FUNCTION`, `TRIGGER`, `BEGIN DISTRIBUTED TRANSACTION`, natively compiled `BEGIN ATOMIC WITH (...)`, temporal tables (`PERIOD FOR SYSTEM_TIME` / `HIDDEN`), `ENCRYPTED WITH` / `MASKED WITH` columns, `OPENJSON ... AS JSON`, graph `MATCH(...)` and `FOR PATH` table references, SQL Server 2025 `||=` (`ConcatEquals`) assignments (with token-preserving fallback for any unknown `AssignmentKind`), inline table-variable `INDEX ... NONCLUSTERED`, `TRUNCATE TABLE ... WITH (PARTITIONS (...))`, `TOP (SELECT ...)`, and `OPTION (...)` hint clauses directly via Doc-IR while expanding tabs to visual columns when preserving relative indentation on fallback statements, and never starts a formatted line with an unbracketed `go` identifier. Plans semicolons, doubled/empty mid-script semicolons, and `;WITH` from one unified per-boundary plan (gated on `Normalize`; preserving `;` before `THROW`, before `WITH`, after `MERGE`, and `END;` before `THROW` under `forceBeginEnd: on`; never emitting `;` after `END TRY` or `GO`, never `;;WITH`, and never `;WITH` as the direct single-statement body of `IF`/`ELSE`/`WHILE`), preserves `BEGIN...END` under `forceBeginEnd: removeRedundant` whenever stripping would create a dangling `ELSE`, attaches clause-boundary comments (`SELECT`/`FROM`/`JOIN`/`WHERE`/`CTE`/`IN`/`INSERT...SELECT`/`TRY...CATCH`) cleanly in Doc-IR while preserving original relative order (keeping trailing block comments on `JOIN` tables and `CASE WHEN` conditions before `ON`/`THEN`, and whenever an interior comment sits at an unmapped expression site, falling back to token-preserving layout while reporting an explicit `commentFallback` skipped span, and preserving multi-line block comment lines verbatim under `trimTrailingWs`), normalizes `joinInner`/`joinOuter`, `tsqlSynProc`/`Tran`/`Exec`, `topParens`, `nolockWith` (multi-hint safe, never `WITH WITH`), `colAliasStyle`/`colAliasAs`, `goCase`/`blankAroundGo`, and T-SQL `nestedBlockComments: flatten`, unwinds long `JOIN`, `UNION ALL`, and binary arithmetic/concatenation chains iteratively without quadratic `Doc.Concat` copying with lazy `Fits` lookahead and O(N) nested subquery/EXISTS/parenthesized-JOIN formatting, supports unified 6-way canonical + `fill` layouts, River alignment, bounded `maxAlignmentPadding`, tabs-for-indent/spaces-for-alignment, unary-minus spacing guard (`a - -1`), banner-exempt `normCommentSpace`, and verifies every declared edit (including Unicode whitespace normalization and O(1) single-token resync) + 2nd-pass idempotence via `SqlFormatVerifier`.

#### BigQuery / GoogleSQL CST/Doc-IR Formatter (`BigQueryFormatter`)

Formats directly over the lossless `GoogleSqlParser` CST and Doc-IR (inline on the `lookup` lane) with fail-closed parse-failure policies (`skipStatement`, `casingOnly`, `abort`), per-statement verification fallback (recovering multi-statement scripts so a single unverified statement falls back verbatim while sibling statements still format), an execution-stack safety guard, range-boundary semicolon, trailing-newline, and mid-line trailing-whitespace preservation, sub-statement selections laid out when they parse on their own (a subquery) and otherwise given the token pass with a `partialStatementRange` conflict rather than a `parseError` span on valid SQL, selections that start or end inside a statement formatting only the complete statements they hold (as a range of their own) and keeping the cut part as written (a statement the formatter cannot parse there is reported, or aborts the format, under `parseFailurePolicy` as in a whole-document format; `casingOnly` cases the whole selection), code beside a range kept apart from it (a range that starts on the space after code keeps that space, one that starts on an empty line keeps it, up to `maxBlankLines` counted with the blank lines just above and below the range, and lays out at the indent of its first line of code past any comment lines (a selection of only blank lines keeps the part of the next line's indent it holds, and one that starts within the spaces of a blank line keeps the line break that ends them), in both dialects, and under Casing Only one that ends on the next line's indentation keeps its line breaks, and code after a range on its last line moves onto a line of its own, at that line's indent, when the range's layout ends in a line comment, such as one moved past a `;`), and an honest Layout-OFF in-place mode that applies AST-role casing, safe token normalizations, and AST-backed `colAliasAs`, `tableAliasAs`, and catalog-backed `qualifyColumns` passes (honoring `parseFailurePolicy` and skipping partial sub-statement ranges with a `partialStatementRange` conflict) without altering whitespace or newlines:

- **AST-role casing (`[C]`):** Distinguishes `DATE(x)` (`fnCase`) from `CAST(x AS DATE)` (`typeCase`), restricts `fnCase` to built-in GoogleSQL functions and built-in namespaces (`SAFE.`/`NET.`/`KEYS.`/`AEAD.`/etc.) so case-sensitive user-defined functions (UDFs), TVFs, qualified calls, backticked names, and `CREATE [TEMP] FUNCTION` names stay as written, keeps `IS NULL`/`NOT NULL` on `kwCase`, supports `fnLikeKwCase` (`CAST`/`SAFE_CAST`/`EXTRACT`/`COALESCE`/`NULLIF`/`IF`), `STRUCT`/`ARRAY` types, `literalCase`, `asCase`, `hexLiteralCase`/`exponentCase`, `@@system_var`, and `insertedKwCase: 'matchPrevailing'`, while never altering backticked identifiers or JS UDF bodies.
- **BigQuery-specific constructs & normalizations:** Pipe syntax (`|>` with `bqPipeLayout`, `bqPipeBreakOverN`, `bqPipeIndent`, `AGGREGATE ... GROUP BY`, `EXTEND`, `SET`, `WHERE`, `SELECT`, `ORDER BY`, `LIMIT`), `bqTrailingComma` (`preserve`/`add`/`remove`, never dropped when Layout-only runs without Normalize, conflict-reported alongside leading commas, suppressed adjacent to protected `-- fmt: skip`/`off` spans and template sentinels; a kept final comma that has its own comment takes a line of its own after a last item that ends in a line comment, and a `;` right after it takes its own line when that comment is a line comment, so each comment stays where the next pass reads it; `remove` also drops a final comma that has comments of its own, which stay beside the last item and lay the list out as the next pass reads them, except a comma with a comment above it on a line of its own, which stays), `bqTypeAliases` strictly in type positions only, `bqBackticks` (`preserve`/`always`/`perSegment`/`strip` with GoogleSQL reserved-word and hyphenated-project guards, never inventing dataset/project prefixes), `bqStringQuotes` (preserving triple-quoted and `r`/`b`/`rb`/`br` literals verbatim), `bqHashComments` (exempting `########`/`--------` banners and `#standardSQL`/`#legacySQL`/`# #Name` directives), `STRUCT<...>` (also the empty `STRUCT<>()`)/`ARRAY<...>`/`SELECT * EXCEPT`/`REPLACE`, `UNNEST ... WITH OFFSET`, `FOR SYSTEM_TIME AS OF` after a table's alias or before it, DDL `OPTIONS (...)` measured independently of `PARTITION BY`/`CLUSTER BY`, scripting blocks (`BEGIN...EXCEPTION...END`, `IF`, `LOOP`, `WHILE`, `FOR`, `REPEAT`, `CALL`, `DECLARE`), `PIVOT`/`UNPIVOT` operators (inline when they fit, otherwise broken and indented inside their parentheses; their columns are never qualified), `MATCH_RECOGNIZE` (each clause on its own line when it does not fit, pattern and definitions kept as written; for all three a comment after the closing parenthesis or above a final `;` that `finalOptional` drops does not break the parentheses), `MODEL`/`TABLE` TVF arguments (`ML.PREDICT(MODEL m, TABLE t)`), set operations with a mode (`INNER`, `FULL`/`LEFT [OUTER]`) and column matching (`BY NAME [ON (...)]`, `[STRICT] CORRESPONDING [BY (...)]`, whose column list takes one column per line when it does not fit or a line comment ends a line in it), also as pipe operators (`|> LEFT UNION ALL CORRESPONDING (...)`), `GRAPH_TABLE (...)` (its graph query's tokens and spacing kept as written, each top-level clause such as `MATCH`, `WHERE` or `COLUMNS` on its own line when it does not fit, while a clause word after a `.` such as `a.filter` is a property; its names are never qualified), Dataform templates (a `${...}` after a space and a complete expression and before the end of a clause, as in `WHERE x = 1 ${when(incremental(), ...)}`, stays a template block beside the code rather than an operand (templates glued together are decided as one run), while one glued to a name (`events_${env}`), followed by an operand, or after `INTERVAL` and its count (an expression of any form) stays part of the expression; templates beside one another keep the space between them, or its absence; and a template block on its own line before a statement's `;` keeps that line), and verbatim JS UDF bodies. A comment on its own line stays on its own line (a multi-line block comment too, its inner lines as written), also beside a clause keyword (`WHERE`, `FROM`, `JOIN`, `ON`, `WITH`, a final `;`), and so does a block comment that starts a line with code after it (`/* label */ expr`, which breaks the list or clause it is in, also before an aligned list's first row; an aligned list does not align rows where such a comment follows other text: before an alias, a value, a column type, a `CASE` result or an `ON` equality, or before a later item after a leading comma), so the next pass reads it the same way and the statement does not fall back; a multi-line block comment that starts on a line of code stays beside that code, one space after it (beside `AND` or `OR` inside a condition, the operand after it continues indented), and comments that share a line stay one space apart (a line comment after a block comment beside a leading comma or after a clause keyword under River takes `trailCommentGap`, as when both trailed the comma; under River the comments after each word of a clause keyword such as `ORDER BY` or `LEFT OUTER JOIN` share the keyword's line, or, when a line comment comes before another of them, move above the clause in their order), also before a `;` and at the end of the script (there, and above a final `;` that `finalOptional` drops, each block comment that `commentStyle: 'line'` turns into a line comment ends its line); a comment that ends the script keeps one blank line above it when the source had one or more; after a leading comma it prints beside the comma, spaced by `trailCommentGap` like a comment that already trailed it (a block comment by one space), while a single line comment that ended an item's line after its comma (`b, -- PII`) stays beside that item (`, b  -- PII`), as does a block comment there that `commentStyle: 'line'` turns into a line comment, in aligned lists and River comma joins too, also when another comment sits above the comma and in lists that print their commas inline (window `PARTITION BY`, `ROLLUP`, `PIVOT ... IN`, `DECLARE`) or keep the source's tokens (`ALTER TABLE` actions, utility statements), where a block comment there keeps the line break after it. Under River a comment on its own line before `AND` or `OR` lines up with that keyword. Under `boolPos: 'after'` the operand after an `AND` or `OR` that ends its line is indented as one after a leading operator is, and an operator that a line comment, or a comment above it, puts on a line of its own starts that line with its operand. `respectFirstBreak` reads the source's break between a list's first two items, not the one the formatter puts after `SELECT` or `VALUES`, so a list it keeps on one line stays there on the next pass. A blank line that `maxBlankLines: 0` removes does not keep a list broken, so the next pass lays it out the same way. Under the layouts that keep the source's line breaks (`preserve` list layouts, `boolPos: preserve`, `commaPos: preserve`), a line break the formatter prints itself, after a multi-line block comment or below a trailing comma whose comments move above the next item, is not read as the source's, so a comment before or after a comma, `AND` or `OR` lays the list out the same way on the next pass; under `colLayout: preserve` a `SELECT` list that the formatter breaks onto the line after `SELECT` is laid out as the next pass reads it (a one-item list then takes `bqTrailingComma: 'add'`). A comment the next pass reads elsewhere does not change the layout either: one after a window's closing parenthesis (`OVER (...)`, `WINDOW w AS (...)`) does not break it, one above `CASE` does not decide whether it fits on one line, the last trailing comment of an aligned list that ends the statement prints after the `;` without lining the others up with it, and a statement's `;` (or a CTE's `,`) that carries its own comment after code ending in a line comment keeps its own line, so the next pass does not read that comment as the next statement's. A comment above a final `;` that `finalOptional` drops ends the script, also when blank lines separated them. A block comment between a function name, `UNNEST` or `GRAPH_TABLE` and its `(` keeps a space on both sides. A word the formatter drops (`OUTER`, `INNER`, `AS`) leaves its comments one space before the next word, an `ASC` with a comment above it is kept under `explicitAsc: 'omit'`, and a comment on an `OPTIONS` item's comma breaks the list as one ending the item does. A comment rewrite (`--c` to `-- c`, `#` to `--`, `/*c*/` to `/* c */`) is declared to verification once, however many candidate layouts emit the comment, so it never fails a valid statement. `CREATE SEARCH INDEX`, `CREATE VECTOR INDEX`, `CREATE ROW ACCESS POLICY` and reservation DDL format as utility statements (keyword casing and spacing, no layout). An external table's `WITH PARTITION COLUMNS` starts its own line, its column list laid out as a `CREATE TABLE`'s. BigQuery ML's `CREATE MODEL` clauses `TRANSFORM (...)`, `INPUT (...)`, `OUTPUT (...)` and named training queries (`AS (training_data AS (...), ...)`) get the same treatment, each on its own line, while the rest of the statement lays out as other `CREATE` statements do. `SELECT WITH DIFFERENTIAL_PRIVACY` stays verbatim with a `parseError` span.
- **Anchors, semicolons & shared Doc-IR parity:** `whereAnchor`/`havingAnchor`/`qualifyAnchor` with top-level `OR` safety (`parenthesize`/`skip`), `whereAnchorScope` (`selectOnly`/`allDml`), safe `removeExisting`, `semicolons: 'finalOptional'` preserving all inter-statement, script-block, and non-EOF range semicolons, River alignment (including `QUALIFY` and `LIMIT`), tabs-for-indent / spaces-for-alignment discipline, `alignAs`/`alignEquals`/`alignOnEquals`/`alignDdl`/`alignCaseThen`/`alignTrailComments` with unified `maxAlignmentPadding` and `alignOutlierPolicy`, unary-minus guard (`a - -1`), and width-driven `IN`-list `fill`. Metadata-backed rewrite rules (`qualifyColumns`, `autoGenAliases`, and `identCase`) read a cached in-memory catalog assembled from connected BigQuery Search Objects metadata (`TryBuildBigQueryFormatCatalog`, strictly bounded to 8,192 table entries and 131,072 columns, skipping date-part/keyword argument positions, table qualifiers, and unknown/correlated column names) and report `requiresMetadata` when disconnected or unindexed.

#### Formatter Studio, Workbench Commands, Detect Style & `.varia-format.json` Folder Trust

- **Formatter Studio (`Tools › Options › Text Editor › SQL Formatting`):** Provides **Essentials** and **Show All** filters with a count of rules, four per-class master switches (`Layout`, `Casing`, `Normalize`, `Rewrite`) in the profile card under **Rule classes in this profile**, dialect/class/modified/search filters in a toolbar of their own, rule and preview panes that grow with the window, the description of the rule under the pointer or focus in the panel at the bottom of Options, a message when a number is out of range (it is saved as the nearest allowed one) or its field is emptied (it keeps its value), per-option `T|BQ` split toggles with per-profile split-value caching (collapsing and re-expanding preserves the BigQuery value), per-option `↺` reset comparing against the profile's own `extends` base, explicit dialect-aware enablement dependencies (`alignOnEquals` under `nlBeforeOn: 'on'` or River; `colAliasAs` disabled on T-SQL under `colAliasStyle: 'equalsLeft'`; `indentJoin`/`indentBool`/`nlAfterSelect` disabled under River; `bracket*` under `sqlBrackets: 'always'`; `whereAnchor` sub-options with `T-SQL only`/`BQ only` scope pills when split), Profile Bar (create/duplicate/rename/confirmed delete/import/export as `.varia-profile.json`, `extends`, `baseVersion`, immediate-save profiles & scoped defaults `Folder → Connection / BQ Project → Dialect → Global` with explicit `Clear / Inherit` and 1-click default promotion on auto-clone; every new or renamed profile gets a name no other has, and one no scope uses says **Not in use**), and docked live preview (`SqlFormattingPreview`) backed by real `language.formatSql` (capped at 500 preview lines / 32 KB with `varia:language-cancel` supersession while **Apply to Query** delegates to `Format Document` with the Studio's draft Engine Behavior and `lintOnlyMode: false` on the full live editor buffer) with live `maxLineWidth` vertical ruler, canned/live-editor/custom SQL sources (locking dialect to the active editor when previewing Current Editor SQL), hover/focus-to-highlight + per-rule Before → After mini-snippets, Myers Diff view with rule attribution, unified **Formatting Report** popover (its button counts the issues that need a look, not the changes), backend retry recovery, and hard-abort blocking of Apply/Copy on verification failure. The **Apply** button in the Options footer saves pending settings. Changes to profiles and scoped defaults save immediately.
  The preview toolbar keeps the sample selector, Formatted and Diff views, Report, Copy and Apply together. The number next to
  the Report icon counts issues. Point to a rule or focus it to read its description below the preview. In a narrow window,
  scroll down from the rules to the preview.
  **Extends** omits profiles that already inherit from this one, even through another profile. If the selected base
  would create a cycle, the editor keeps the previous base and explains why.
  Profile edits save in order, including changes to separate fields of the same rule. **Per-Keyword Casing Overrides**
  accepts up to 64 comma-separated pairs like `in=Upper, as=lower`. The keyword and casing are case-insensitive.
  The feedback strip names skipped entries. If none are valid, the list stays unchanged. Clear the field to remove the list.
- **Engine Behavior (`[B]`):** Kept strictly outside profiles (`parseFailurePolicy`, `verifyFormattingOutput`, `lintOnlyMode`, `confirmRewriteDiff`, `formatOnSave`, `formatOnPaste`, `formatOnExecute`, `trimTrailingWhitespace`, `insertFinalNewline`, `lineEndings`) and forbidden in `.varia-format.json`. Automatic triggers (`formatOnSave` on already-saved files during Save, Save All, and close-prompt Save — skipping untitled first saves and Save As, and rolling back the format edit if a file-backed save prompt such as read-only, changed-on-disk, or legacy encoding is cancelled — `formatOnPaste`, and opt-in `formatOnExecute`, where heavy ~241 KB single-line-per-statement scripts under the 250 KB cap can add ~645–742 ms before execution) silently skip documents larger than `250,000` UTF-16 code units (`languageLimits.documentCharacters`) and disable Rewrite-class rules whenever `confirmRewriteDiff` is enabled so unconfirmed rewrites are never written or executed. Manual formatting applies per-hunk minimal edits from the Myers/Patience line diff in one atomic undo step (preserving bookmarks, decorations, and compact undo history even when both line 1 and the final newline change), honors explicit `lineEndings` (`lf`/`crlf`) on the Monaco model, cancels F5 execution if the buffer or selection changes while `formatOnExecute` is in flight, and reports non-directive skipped spans (`parseError`, `unsupportedConstruct`, `commentFallback`) rather than claiming "Already formatted": a warning with the count, up to three line ranges, the first reason, **Go to Statement** and **Open Formatter Studio**. A `parseError` span is worded as a statement the formatter could not parse, since it is often valid SQL the formatter does not read yet. Span lines are document lines: the backend maps lines hidden by masked `-- fmt: off` regions, templates and Dataform blocks back to the source (Format Selection inside a statement the formatter cannot parse names that statement's lines and parse error, not the selection's own or the script's first error), and also reports where each statement it kept as written landed in the formatted text (`formattedStartLine`/`formattedEndLine`, recorded by the printer where it put the statement's first token and last line, so re-indenting in a block, splitting a line of statements, or an earlier statement or comment with the same text does not shift it). T-SQL statements that fall back (`commentFallback`, `unsupportedConstruct`) are re-cased and re-indented rather than kept byte for byte, and are reported the same way. A T-SQL parse error's `Line N, column M:` prefix names a document line, like the span's own lines; the batch is kept as written, so wherever the span is moved onto the formatted text's lines, that line moves with it (and is dropped if it lies outside the span). After a format applies, the warning and the Formatting Report name those lines, and Formatter Studio's preview report names lines of the preview it sits beside; spans without them (a T-SQL batch kept as written for a parse error, `-- fmt: off` regions) are moved through the line diff, which is exact for text that comes out unchanged. Go to statement follows a decoration over the warning's statements (the first span's first line to the last span's last line), so it still lands there after later edits, and activates the query first when another tab of its editor group has taken the shared editor or the run was on a query not in an editor (Save All keeps the editor of the warning it updates). A warning about skipped statements belongs to its editor model (a Cross-Engine Split tab's SQL Server and BigQuery panes each keep their own, and disposing the model or closing the query closes its warnings): the outcome of the next whole-document run the formatter completes (Format Document, `formatOnSave`, `formatOnExecute` for the whole script) replaces it, and one that skips nothing removes it, so it never cites line numbers from an earlier run. A run that is refused (a read-only editor) or fails (the formatter unavailable, a backend error, an aborted run) learned nothing about skipped statements and left the text as it was, so it leaves the editor's warnings and their Go to statement as they are. A range run (Format Selection, Format Statement at Caret, `formatOnPaste`, `formatOnExecute` for the caret statement) hears only about its own range, so it never removes or rewrites a whole-document run's warning; a manual one shows its own warning beside it, replacing the editor's previous range warning, and the next whole-document run takes both away. A range run of any trigger that skips nothing and whose range covers the range warning's decoration (every statement it names, where they are now) removes that range warning. Automatic whole-document runs raise no new warning but update one still on screen (a range warning becomes the whole-script one, and one that already reads the same stays as it is, not read out again), or remove it once nothing is skipped, and one that fails leaves the warning as it is. When a cancelled save prompt rolls back a `formatOnSave` edit, the editor's warnings go back to what they were when that save's format applied (one dismissed or cleared since, even while the formatter was still running, stays gone), with Go to statement and range coverage on the lines their decorations had followed the statements to by then, not the lines first named. With `confirmRewriteDiff` on, an automatic run already asks for Rewrite rules off, so it takes the ordinary path; only if the formatter still reports Rewrite changes does a safeguard skip it, and then the text stays as it was and the run's report still updates the warning. A manual run cancelled at its Rewrite prompt, or one that cannot show the prompt, leaves the text as it was too, so its report updates the warning the same way (raising none if none is on screen, and leaving one in place if the text was edited while the prompt was open), or removes it when nothing is skipped. Other formatter notices stay unkeyed, so the same one from several editors counts up on one notification. A failure (the formatter unavailable, a backend error, an aborted run) never leaves by itself, so it still takes the place of its editor's previous failure (an abort reason that names a different size each run does not stack up), and that editor's next whole-document run that the formatter completes removes it once no other editor's latest failure is the same notification. Failures count up only among themselves (their own notification `group`), so a failure never folds into another source's notice with the same sentence, and removing it never takes that notice down. Disposing an editor's model or closing its query releases that editor's failure the same way, so a failure it shared still goes once the other editors' runs complete.
- **Token-Aware Detect Style (`src/shared/formatting/detect-style.ts`):** Strips strings, comments (including nested T-SQL block comments and BigQuery `#`), and quoted identifiers before scanning; excludes river-aligned clause lines and `CASE`-alignment lines when computing indentation steps; classifies parameterized types (e.g. `VARCHAR(50)`) as data types, skips object names after `INTO`/`TABLE`/`VIEW`/`PROCEDURE`/`FUNCTION`/`EXEC`, and ignores `CAST(... AS type)` for column-alias detection; writes dialect-scoped `{ tsql, bq }` split overrides so detecting T-SQL and BigQuery preserves both dialects; never infers Rewrite rules; says what it found with the rule names of the page; updates `"Detected from Source"` in place on repeated clicks.
- **Workbench Format Commands & Caret Profile Picker:** **Format Document** (`Alt+Shift+F` on Windows/Linux, `Ctrl+Shift+F` on macOS), **Format Selection** (`Ctrl+K Ctrl+F` / `⌘K ⌘F`), **Format Statement at Caret**, and the caret-anchored IntelliSense-style **Format With Profile…** picker (`Ctrl+K F` / `⌘K F`, opening with the resolved profile selected and visible at the current scope, `Enter` to format, `Shift+Enter` to set default at chosen scope, `Tab` to cycle scope).
  To lay out a column list such as `a,b`, select the complete SELECT statement or use **Format Statement at Caret**.
- **Hardened `.varia-format.json` & Dedicated SQL Folder Trust (`<userData>/sql-format-trust.json`):**
  - Supported `.varia-format.json` keys: `defaultProfile` (or alias `profile`) to select a named built-in/custom profile ID, or inline overrides via `extends`, `baseVersion`, `enabledClasses`, `overrides`, `name` (optional; auto-generated folder names truncate cleanly to 64 chars), `description`, and optional `$schema`. URLs/paths in `extends`/`profile` and all `[B]` Engine Behavior keys are forbidden.
  - **Trust flow:** Folders default to untrusted (ignoring `.varia-format.json` only, never restricting Rewrite rules on the user's own profiles). In **Formatter Studio › Folder Trust**, inspect the full discovered folder and file path (with a parent-folder notice when located above the script's directory) and click **Trust folder** (bound to the displayed canonical `expectedConfigDir`; refused if a closer config appeared or `ignoredReason !== 'untrusted'`). Trusted-but-invalid configs display their `ignoredReason` and error and fall back cleanly to scoped defaults; trust can be revoked at any time from the same popover.
  - **Security & caching:** Main resolves script directories strictly via `SqlFileStore.sessionFile(fileId)?.path` (returning `null` cleanly on unsaved tabs), runs `validateRawPathSyntax` + `verifyNoUnsafeSymlinksBeforeRealpath` before `nativeRealpath`, reads via `readRegularFile(..., 65_536, { followLinks: false, expect })`, rejects UNC/device/ADS, `/tmp` and `os.tmpdir()` (hoisting `realpath(tmpdir)` outside the walk loop), caps upward walks at 16 levels (stopping at `.git`, home, or root), caches validated resolutions per trust-store generation + directory/file `(dev, ino, mtimeNs, size)` stamps, and enforces 64 KiB + JSON depth/key limits.

## Scope and limits

- Implemented: 100% in-process `ScriptDom` + `IndexLookup` SQL Server completion, 3-level hover, and live syntax +
  catalog-binding diagnostics across all auth modes (SQL Login, Windows Authentication, and **Microsoft Entra ID**) and
  disconnected tabs, lazy completion-item schema previews (via local Search Objects `language.lookup` on both BigQuery
  and SQL Server), metadata-cache refresh, Go To Definition, unified status bar IntelliSense popover, T-SQL + BigQuery
  CST/Doc-IR formatting (`language.formatSql`), Formatter Studio UI, caret-anchored Format Profile Picker, token-aware
  Detect Style, and hardened `.varia-format.json` folder trust. Not yet: signature help.
- Documents above 250,000 UTF-16 code units edit and execute normally without language requests (automatic formatting triggers `formatOnSave`, `formatOnPaste`, and `formatOnExecute` also skip silently above this threshold, while manual Format Document remains available up to 1,000,000 characters).
- Completion keeps at most 128 documents and returns at most 500 items per response (and 1,000,000 aggregate characters),
  prioritizing FK join suggestions, exact matches, and columns before truncation so later catalog names stay reachable.
- Diagnostics return at most 1,000 issues per document (and 262,144 aggregate characters, 4,096 chars per message), with
  explicit truncation reporting (`isIncomplete`).
- When `objectExplorer.search.indexOnConnect` is off or a database is `CHILDREN_LEFT_OUT`, `Skipped`, or `Absent`,
  completion continues serving keywords, built-in functions, `@@` globals, `#temp` tables, `@vars`, and CTEs, diagnostics
  continue serving live syntax checking, and the status bar popover surfaces a one-click **Build Index** / **Refresh
  index** action.

### Documents and concurrency

- **Document cap.** The broker tracks at most 128 documents. A new one waits for a close under way; otherwise the least
  recently used document with no request in progress is released. Only when all 128 have requests in progress is the new
  one refused as busy.
- **Zero external child processes.** SQL Server completion, hover, diagnostics, and cache refresh run strictly in-process
  in the .NET backend (`TsqlLanguageService`, `TsqlScopeReader`, `TsqlCompletionService`, `TsqlHoverService`,
  `TsqlDiagnosticService`). Foreground completion/hover/refresh preempt pending background diagnostics for their document,
  which resume once they settle. The broker keeps SHA-256 text fingerprints, not buffer copies.
- **Management actions** pause language requests (`language.Suspend()`) during rename, detach, restore and similar, and
  mark the affected database stale in Search Objects so the next request picks up changes. The pause covers all providers.

## Live validation

Use a disposable development SQL Server with marked scratch fixtures; the backend suite creates two uniquely named, marked
databases with different columns and drops only its own in `finally`.

```powershell
npm run build:smoke
$env:VARIA_TEST_SQL_SERVER = 'lpc:.' # Windows local instance; use your development server elsewhere.
$env:VARIA_TEST_SQL_SCRATCH = '1'
npm run test:language:live
npm run test:language:ui
```

For SQL authentication also set `VARIA_TEST_SQL_USER` and `VARIA_TEST_SQL_PASSWORD` (never in command arguments).

The backend suite covers table/column completion, hover after unsaved edits, live syntax and catalog-binding diagnostics,
external schema changes plus refresh, identical SQL in different databases, close, disconnect and cleanup; refresh checks
preserve a real session's transaction and temporary table. The UI suites drive Monaco's suggestion and hover widgets in
split groups, switch to a panel's OS popout and back, then refresh and dock back keeping each query's
context. CI (`ci.yml`) runs the backend suite and, on Linux smoke shard 3, the UI suite against its disposable SQL Server
2022 instance; packaging checks verify zero bundled legacy language-server files and offline startup.

References: [Monaco completion API](https://microsoft.github.io/monaco-editor/typedoc/interfaces/editor_editor_api.languages.CompletionItemProvider.html).
