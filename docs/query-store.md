# Query Store Dashboard

Varia's Query Store Dashboard lets you inspect regressed queries, top resource consumers, tracked queries, forced plans, and database Query Store configuration on SQL Server 2016+, Azure SQL Database, and Azure SQL Managed Instance, with an integrated `ChartView` plan timeline, embedded Pixi `PlanViewer`, 1-click native **Compare Plans…**, and guarded plan forcing through `ActionService`.

## Object Explorer

Expanding a user database on SQL Server 2016+ / Azure SQL / Managed Instance shows the **Query Store** folder with a database-level status badge (`Enabled`, `Read-only database`, or `Off`, derived from `sys.databases.is_query_store_on` and `is_read_only` inside the existing server-pool database check without opening a per-database connection; system databases omit the badge) and five sub-items:

- **Regressed Queries**
- **Top Resource Consuming Queries**
- **Tracked Queries**: its list has a box for a query ID or part of the SQL text, with **Find**.
- **Queries With Forced Plans**
- **Query Store Overview**

Pressing `Enter`, double-clicking any sub-item, right-clicking the folder (**Open Query Store**), or running **Tools: Query Store** (`queryStore.open`) from the Command Palette opens the dashboard for the focused database (resolving Explorer nodes inside a database such as tables or schemas, or prompting with a database quick pick excluding `master` and `tempdb` when no user database is focused; exact case-sensitive database matching) and reads the live Query Store operation mode (`Read Write`, `Read Only`, `Off`, or `Error`) from `sys.database_query_store_options`. The page takes the focus, so its keys work at once; when there is no list to show, as when Query Store is off or cannot be read, the focus is on the view picker. Check the server and database in the breadcrumb before the **Query Store** title. They also appear in the tab name. The command is unavailable until a SQL Server is connected.

When the connection is lost, the dashboard says so and keeps its view, window and metric. Reconnect and Reconnect All move
it, and the plan comparisons opened from it, to the new connection to the same server, and it reads again. If Query Store's
state cannot be read, the queries stay with a **Refresh failed** chip, and a timeline or plan that was never read says so.
If the queries themselves cannot be read, the page shows the error with **Retry**.

## Read Path (`queryStore.query`)

All Query Store reads run as constant, parameterized DMV queries against `sys.database_query_store_options`, `sys.query_store_query`, `sys.query_store_query_text`, `sys.query_store_plan`, `sys.query_store_runtime_stats`, and `sys.query_store_runtime_stats_interval` on Query Store's own dedicated **` - Query Store`** database-scoped connection pool (never sharing Object Explorer's pool and never using cross-database `USE`, ensuring full compatibility with Azure SQL Database and contained users):

- **Fixed read prologue & lock safety:** `SET NOCOUNT ON; SET TRANSACTION ISOLATION LEVEL READ UNCOMMITTED; SET LOCK_TIMEOUT 1000; SET DEADLOCK_PRIORITY LOW;`, avoiding `CatalogSql.Builtins` (`DATABASEPROPERTYEX`, etc.) and `HAS_PERMS_BY_NAME` so uncommitted DDL in another session never blocks reads.
- **Aggregate-first ranking & single-pass Wait Time:** Ranked queries aggregate by `query_id`, take `TOP (@top)` once (fetching plan counts and force flags via correlated `OUTER APPLY` so the ranked aggregate and `TOP` sort never run twice), join SQL text/objects/schemas only for the top rows, and compute `ROW_NUMBER()` only for `Last`. Wait Time aggregates waits (`sys.query_store_wait_stats`) and executions (`sys.query_store_runtime_stats`) together in a single-pass hint-free `UNION ALL` + `GROUP BY query_id` across both Top Resource and Regressed views — never joining separate wait and execution aggregates and requiring zero query or join hints (avoiding both correlated nested-loop scans and Msg 8622).
- **Server time:** Every window is measured from the server's own time (`SYSDATETIMEOFFSET()`), read before the query, so a server whose clock differs from this computer's still shows its latest queries. A window ends one minute past that time, because Query Store can stamp executions slightly ahead of it.
- **Overlap & history windows:** **Regressed Queries** compares the selected recent window (`5m`, `15m`, `1h`, `24h`, or `7d`; interval overlap `start_time <= @end_utc AND end_time > @recent_start_utc`) against a strictly disjoint, longer completed baseline history (`end_time <= @recent_start_utc`: `5m` vs `1h`, `15m` vs `6h`, `1h` vs `24h`, `24h` vs `7d`, `7d` vs `21d`, automatically widened inside the same batch to at least `2 × interval_length_minutes` from `sys.database_query_store_options`), keeping the full lookback (`<= 28d` on standard stores) inside SQL Server's default 30-day `STALE_QUERY_THRESHOLD_DAYS` retention and ensuring completed history intervals are found at every minute of the day even on coarse interval configurations such as `INTERVAL_LENGTH_MINUTES = 1440` without overlapping recent spikes into history. Because Query Store aggregates runtime statistics per interval, when the selected recent window is shorter than `interval_length_minutes` (for example `5m` or `15m` on an hourly or daily interval store), the recent bucket reflects the overlapping interval rather than only the last few minutes. (`30d` remains available in Top Resource, Tracked, and Forced Plans.)
- **Real DMV Statistics Only:** Runtime metrics offer `Total`, `Avg` (execution-weighted), `Min`, `Max`, `StdDev` (pooled execution-weighted `SQRT(SUM(SQUARE(stdev) * n) / SUM(n))`), and `Last` directly from Query Store runtime DMVs. **Wait Time** offers only `Total` and `Avg` (`SUM(total_query_wait_time_ms) / SUM(count_executions)` across all wait categories and execution types, matching SSMS without summing per-category `Min`/`Max`/`StdDev`/`Last`).
- **Hard caps & explicit truncation:** Top **200** ranked queries, top **100** plans per query (`plansTruncated`), latest **100** distinct statistics intervals (`intervalsTruncated`), **262,144**-character SQL text (`sqlTruncated`, noted both in a zero-shift **Truncated** chip popover and in tabs opened by **Open SQL**), and **16 MiB** Showplan XML ceiling (with a shared **64 MiB** cross-document UTF-8 byte budget enforced across both the renderer LRU plan cache—skipping plans over **4 MiB**—and open Plan Comparison tabs; opening another Plan Comparison tab that would exceed 64 MiB is refused with a notification until an existing comparison tab is closed).
- **Version & Edition Gating:** **Wait Time** (`sys.query_store_wait_stats` and `wait_stats_capture_mode_desc`) is strictly gated to SQL Server 2017+ (`Major >= 14`), Azure SQL Database (`EngineEdition == 5`), and Azure SQL Managed Instance (`EngineEdition == 8`). SQL Server 2016 (`Major == 13`) hides the Wait Time metric and never queries `sys.query_store_wait_stats`.
- **Permissions:** Reads require `VIEW DATABASE STATE` (or `VIEW DATABASE PERFORMANCE STATE` on SQL Server 2022+).

## Write Path (`ActionService`)

All plan modifications route strictly through `ActionService` (`actions.script` and `actions.execute`) on an unpooled, database-scoped connection (no cross-DB `USE`):

- **Force Plan** (`queryStoreForcePlan`): `EXEC sys.sp_query_store_force_plan @query_id = @query_id, @plan_id = @plan_id;`
- **Unforce Plan** (`queryStoreUnforcePlan`): `EXEC sys.sp_query_store_unforce_plan @query_id = @query_id, @plan_id = @plan_id;`
- **Remove Plan** (`queryStoreRemovePlan`): `EXEC sys.sp_query_store_remove_plan @plan_id = @plan_id;`

Before executing, `ActionService` verifies that the database is writable (`sys.databases.is_read_only`, `is_in_standby`, `source_database_id`), not on a secondary replica (`readonly_reason & 8`), and in Query Store `READ_WRITE` mode; SQL Server enforces database `ALTER` permission directly (`229`/`297` → `PERMISSION_DENIED`). Live-checked **Production** connections and **Remove Plan** ask first, in a popover at the pressed button that names the plan; **Script Instead** opens the T-SQL without running it.

The plan timeline plots each interval at its start. A single interval spans its actual bounds, stopping at
the server's sample time while the interval is still open. The axis includes dates for multi-day windows and
when the timeline crosses midnight. Point to a sample or use the arrow keys on the chart to see the full
scheduled interval in local time. UTC offsets distinguish repeated clock times when daylight saving time ends.

Drag the dividers under the ranked list and the plan timeline to resize them (arrow keys work too, and a double-click resets);
the plan takes the rest, and the page scrolls when that is too little for it. Sizes are remembered on this computer.
While the page reads the queries, at first and on **Refresh**, the list's header says **Loading…**; on Overview it is beside the buttons
that open the other views.
When you choose another query, the timeline, the plan actions and the plan before it stay, dimmed and unavailable, until its own arrive.
When you choose another plan, the graph before it stays the same way until the new one is drawn.

**Script** opens the docked **Script** drawer, and closes it again. The drawer opens as high as its script needs, up to a third of the page, and the plan keeps its height and zoom, also over a switch to another tab: the page above the drawer scrolls. Drag the drawer's top edge (or use the arrow keys on it) to give it another height. It previews the exact T-SQL (`actions.script`). When the selection changes, the open
drawer replaces the previous SQL with a **Force Plan** or **Unforce Plan** preview for the new plan.
You can copy, save or open the script in a query window once the new preview is ready. After a plan
change, scripts and further plan changes wait for updated details. If the refresh fails, choose **Refresh**.
The breadcrumb, title and filters share one row. In a narrow pane, use the arrows after the filters to scroll the row.
The status and **Refresh** stay in view. If only the status icon fits, point to it or select it for details.
The plan actions have their own arrows at either end.

## Native Pixi Plan Comparison

When a selected query has two or more captured plans, click **Compare Plans…** to open both Showplan XMLs side by side in Varia's native Pixi Plan Comparison tab with linked operator selection, zoom, pan, differences, and pairing list.
