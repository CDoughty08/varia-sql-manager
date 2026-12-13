# Query Store Dashboard

Varia's Query Store Dashboard lets you inspect regressed queries, top resource consumers, tracked queries, forced plans, and database Query Store configuration on SQL Server 2016+, Azure SQL Database, and Azure SQL Managed Instance, with an integrated `ChartView` plan timeline, embedded Pixi `PlanViewer`, 1-click native **Compare Plans…**, and guarded plan forcing through `ActionService`.

## Object Explorer

Expanding a user database on SQL Server 2016+ / Azure SQL / Managed Instance shows the **Query Store** folder with a status badge (`On`, `Read Only`, or `Off`, derived from `sys.databases.is_query_store_on` and `is_read_only` inside the existing server-pool database check without opening a per-database connection; system databases omit the badge) and five sub-items:

- **Regressed Queries**
- **Top Resource Consuming Queries**
- **Tracked Queries**
- **Queries With Forced Plans**
- **Query Store Overview**

Pressing `Enter`, double-clicking any sub-item, right-clicking the folder (**Open Query Store**), or running **Tools: Query Store** (`queryStore.open`) from the Command Palette opens the dashboard for that database (exact case-sensitive database matching) and reads the full Query Store mode (`Read Write`, `Read Only`, `Off`, or `Error`) from `sys.database_query_store_options`.

## Read Path (`queryStore.query`)

All Query Store reads run as constant, parameterized DMV queries against `sys.database_query_store_options`, `sys.query_store_query`, `sys.query_store_query_text`, `sys.query_store_plan`, `sys.query_store_runtime_stats`, and `sys.query_store_runtime_stats_interval` on a **database-scoped pooled connection** (never cross-database `USE`, ensuring full compatibility with Azure SQL Database and contained users):

- **Fixed read prologue & lock safety:** `SET NOCOUNT ON; SET TRANSACTION ISOLATION LEVEL READ UNCOMMITTED; SET LOCK_TIMEOUT 1000; SET DEADLOCK_PRIORITY LOW;`, avoiding `CatalogSql.Builtins` (`DATABASEPROPERTYEX`, etc.) and `HAS_PERMS_BY_NAME` so uncommitted DDL in another session never blocks reads.
- **Aggregate-first ranking:** Ranked queries aggregate by `query_id` and take `TOP (@top)` before joining SQL text, objects, schemas, and plan flags, compute `ROW_NUMBER()` only for `Last`, and isolate wait-stats and runtime-stats aggregates via join-level `HASH JOIN` between the pre-aggregated `wait_agg`/`exec_agg` CTEs so in-memory runtime-stats TVFs are never re-executed in nested loops.
- **Overlap & history windows:** **Regressed Queries** compares the selected recent window (interval overlap `start_time <= @end_utc AND end_time > @recent_start_utc`) against a strictly disjoint, longer completed baseline history (`end_time <= @recent_start_utc`: `1h` recent vs `24h` history, `24h` vs `7d`, `7d` vs `30d`, etc.), so default 60-minute intervals report regressions at every minute of the hour without overlapping recent spikes into history.
- **Real DMV Statistics Only:** Offers `Total`, `Avg` (execution-weighted), `Min`, `Max`, `StdDev` (pooled execution-weighted `SQRT(SUM(SQUARE(stdev) * n) / SUM(n))`), and `Last` directly from Query Store runtime DMVs. Wait Time sums all wait categories per `(plan_id, interval_id)` first before aggregating across intervals (`avg = total / executions`) and ranks `Last` down to a single plan.
- **Hard caps & explicit truncation:** Top **200** ranked queries, top **100** plans per query (`plansTruncated`), latest **100** distinct statistics intervals (`intervalsTruncated`), **262,144**-character SQL text (`sqlTruncated`, noted both in a zero-shift **Truncated** chip popover and in tabs opened by **Open SQL**), and **16 MiB** Showplan XML ceiling (with a **64 MiB** cross-document renderer LRU cache that skips plans over **4 MiB**).
- **Version & Edition Gating:** **Wait Time** (`sys.query_store_wait_stats` and `wait_stats_capture_mode_desc`) is strictly gated to SQL Server 2017+ (`Major >= 14`), Azure SQL Database (`EngineEdition == 5`), and Azure SQL Managed Instance (`EngineEdition == 8`). SQL Server 2016 (`Major == 13`) hides the Wait Time metric and never queries `sys.query_store_wait_stats`.
- **Permissions:** Reads require `VIEW DATABASE STATE` (or `VIEW DATABASE PERFORMANCE STATE` on SQL Server 2022+).

## Write Path (`ActionService`)

All plan modifications route strictly through `ActionService` (`actions.script` and `actions.execute`) on an unpooled, database-scoped connection (no cross-DB `USE`):

- **Force Plan** (`queryStoreForcePlan`): `EXEC sys.sp_query_store_force_plan @query_id = @query_id, @plan_id = @plan_id;`
- **Unforce Plan** (`queryStoreUnforcePlan`): `EXEC sys.sp_query_store_unforce_plan @query_id = @query_id, @plan_id = @plan_id;`
- **Remove Plan** (`queryStoreRemovePlan`): `EXEC sys.sp_query_store_remove_plan @plan_id = @plan_id;`

Before executing, `ActionService` verifies that the database is writable (`sys.databases.is_read_only`, `is_in_standby`, `source_database_id`), not on a secondary replica (`readonly_reason & 8`), and in Query Store `READ_WRITE` mode; SQL Server enforces database `ALTER` permission directly (`229`/`297` → `PERMISSION_DENIED`). The docked **Script** drawer previews the exact T-SQL (`actions.script`), and live-checked **Production** connections and **Remove Plan** require explicit confirmation before execution.

## Native Pixi Plan Comparison

When a selected query has two or more captured plans, click **Compare Plans…** to open both Showplan XMLs side by side in Varia's native Pixi Plan Comparison tab with linked operator selection, zoom, pan, differences, and pairing list.
