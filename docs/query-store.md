# Query Store Dashboard

Varia's Query Store Dashboard lets you inspect regressed queries, top resource consumers, tracked queries, forced plans, and database Query Store configuration on SQL Server 2016+, Azure SQL Database, and Azure SQL Managed Instance, with an integrated `ChartView` plan timeline, embedded Pixi `PlanViewer`, 1-click native **Compare Plans…**, and guarded plan forcing through `ActionService`.

## Object Explorer

Expanding a database on SQL Server 2016+ / Azure SQL / Managed Instance activates the **Query Store** folder with a live mode badge (`Read Write`, `Read Only`, `Off`, or `Error`) and five sub-items:

- **Regressed Queries**
- **Top Resource Consuming Queries**
- **Tracked Queries**
- **Queries With Forced Plans**
- **Query Store Overview**

Pressing `Enter`, double-clicking any sub-item, right-clicking the folder (**Open Query Store**), or running **Tools: Query Store** (`queryStore.open`) from the Command Palette opens the dashboard for that database.

## Read Path (`queryStore.query`)

All Query Store reads run as constant, parameterized DMV queries against `sys.database_query_store_options`, `sys.query_store_query`, `sys.query_store_query_text`, `sys.query_store_plan`, `sys.query_store_runtime_stats`, and `sys.query_store_runtime_stats_interval` on a **database-scoped pooled connection** (never cross-database `USE`, ensuring full compatibility with Azure SQL Database and contained users):

- Fixed read prologue: `SET NOCOUNT ON; SET TRANSACTION ISOLATION LEVEL READ UNCOMMITTED; SET LOCK_TIMEOUT 1000; SET DEADLOCK_PRIORITY LOW;`
- Hard caps: top **200** ranked queries, last **100** interval buckets per query, and **16 MiB** Showplan XML ceiling.
- **Version & Edition Gating:** **Wait Time** (`sys.query_store_wait_stats` and `wait_stats_capture_mode_desc`) is strictly gated to SQL Server 2017+ (`Major >= 14`), Azure SQL Database (`EngineEdition == 5`), and Azure SQL Managed Instance (`EngineEdition == 8`). SQL Server 2016 (`Major == 13`) hides the Wait Time metric and never queries `sys.query_store_wait_stats`.
- **Real DMV Statistics Only:** Offers `Total`, `Avg`, `Min`, `Max`, `StdDev`, and `Last` directly from Query Store runtime DMVs.
- **Permissions:** Reads require `VIEW DATABASE STATE` (or `VIEW DATABASE PERFORMANCE STATE` on SQL Server 2022+).

## Write Path (`ActionService`)

All plan modifications route strictly through `ActionService` (`actions.script` and `actions.execute`) on an unpooled, database-scoped connection (no cross-DB `USE`):

- **Force Plan** (`queryStoreForcePlan`): `EXEC sys.sp_query_store_force_plan @query_id = @query_id, @plan_id = @plan_id;`
- **Unforce Plan** (`queryStoreUnforcePlan`): `EXEC sys.sp_query_store_unforce_plan @query_id = @query_id, @plan_id = @plan_id;`
- **Remove Plan** (`queryStoreRemovePlan`): `EXEC sys.sp_query_store_remove_plan @plan_id = @plan_id;`

Before executing, `ActionService` verifies database `ALTER` permission, writable database / primary replica status, and Query Store `READ_WRITE` mode. The docked **Script** drawer previews the exact T-SQL (`actions.script`), and Production connections and **Remove Plan** require explicit confirmation before execution.

## Native Pixi Plan Comparison

When a selected query has two or more captured plans, click **Compare Plans…** to open both Showplan XMLs side by side in Varia's native Pixi Plan Comparison tab with linked operator selection, zoom, pan, differences, and pairing list.
